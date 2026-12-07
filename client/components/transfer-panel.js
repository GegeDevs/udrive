import { withScope } from '../drive-scope.js';

let uploadQueue = [];
let downloadQueue = [];
let transferQueue = [];
let panelEl = null;
let floatingBtn = null;
let isMinimized = false;
let lastProgressNotify = 0;
let panelVisible = true;
let panelRendered = false;
let activeUploads = 0;
let uploadCompleteCallback = null;
let onChangeCallback = null;
let abortControllers = new Map();
let pausedDownloads = new Map();

// === Public API ===

export function onTransferChange(cb) {
  onChangeCallback = cb;
}

export function getTransferState() {
  return {
    uploads: {
      active: uploadQueue.filter(i => i.status === 'uploading').length,
      waiting: uploadQueue.filter(i => i.status === 'waiting').length,
      completed: uploadQueue.filter(i => i.status === 'done').length,
      total: uploadQueue.length
    },
    downloads: {
      active: downloadQueue.filter(i => i.status === 'downloading').length,
      completed: downloadQueue.filter(i => i.status === 'done').length,
      total: downloadQueue.length
    }
  };
}

export function onUploadComplete(callback) {
  uploadCompleteCallback = callback;
}

export function getAllTransfers() {
  return [
    ...uploadQueue.map(i => ({ ...i, name: i.file?.name || i.name, size: i.file?.size || i.size || 0 })),
    ...downloadQueue.map(i => ({ ...i, name: i.fileName, size: i.totalSize || 0 })),
    ...transferQueue.map(i => ({ ...i, name: i.fileName, size: 0 }))
  ];
}

// Upload
export function addToUploadQueue(file, folderId) {
  // Nama + ukuran sama dengan unggahan yang tertunda (dijeda atau terputus) di
  // folder yang sama = lanjutkan sesi Drive-nya, bukan mulai unggahan kedua.
  const pending = uploadQueue.find(
    (i) => i.status === 'paused' && (i.file?.name || i.name) === file.name && (i.file?.size || i.size) === file.size && (i.folderId || null) === (folderId || null)
  );
  if (pending) {
    pending.file = file;
    pending.status = 'waiting';
    renderPanel(true);
    notifyChange();
    processUploadQueue();
    return pending;
  }

  const item = { id: Date.now() + Math.random(), file, folderId, type: 'upload', status: 'waiting', progress: 0, speed: 0, error: null };
  uploadQueue.push(item);
  saveState();
  renderPanel(true);
  notifyChange();
  processUploadQueue();
  return item;
}

// Download background
export function downloadBackground(fileId, fileName) {
  const item = { id: Date.now() + Math.random(), fileId, fileName, type: 'download', status: 'downloading', progress: 0, speed: 0, received: 0, totalSize: 0 };
  downloadQueue.push(item);
  saveState();
  renderPanel(true);
  notifyChange();
  startDownload(item);
}

// Transfer ownership (background)
export function addTransferOwnership(fileId, fileName, targetAccountId) {
  const item = { id: Date.now() + Math.random(), fileId, fileName, targetAccountId, type: 'transfer', status: 'transferring', progress: 0 };
  transferQueue.push(item);
  renderPanel(true);
  notifyChange();
  startTransferOwnership(item);
  return item;
}

async function startTransferOwnership(item) {
  try {
    const res = await fetch(withScope(`/api/files/${item.fileId}/transfer-owner`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetAccountId: item.targetAccountId })
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `Transfer failed: ${res.status}`);
    }
    item.status = 'done';
    item.progress = 100;
  } catch (err) {
    item.status = 'failed';
    item.error = err.message;
  }
  renderPanel(true);
  notifyChange();
}

// Download browser
export async function downloadViaBrowser(fileId, fileName) {
  const res = await fetch(withScope(`/api/files/${fileId}/download-token`), { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  if (!res.ok) throw new Error('Failed to generate download link');
  const { token } = await res.json();
  const a = document.createElement('a');
  a.href = `/dlink/${token}`;
  a.download = fileName;
  a.click();
}

// === Upload Logic ===

const UPLOAD_CONCURRENCY = 3;

function processUploadQueue() {
  // Start up to UPLOAD_CONCURRENCY uploads; each completion pumps again so
  // items added while others are in flight still start immediately.
  while (activeUploads < UPLOAD_CONCURRENCY) {
    const item = uploadQueue.find(i => i.status === 'waiting');
    if (!item) break;

    item.status = 'uploading';
    activeUploads++;
    renderPanel(true);
    notifyChange();

    (async () => {
      try {
        await uploadWithProgress(item);
        if (item.status !== 'cancelled') {
          item.status = 'done';
          item.progress = 100;
          item.speed = 0;
        }
      } catch (err) {
        // Di-pause: potongan yang belum selesai dibuang, sesi Drive tetap hidup.
        if (item.status === 'paused') {
          /* resume memakai sesi yang sama */
        } else if (item.status !== 'cancelled') {
          item.status = 'failed';
          item.error = err.message;
        }
      }
      activeUploads--;
      saveState();
      renderPanel(true);
      notifyChange();
      processUploadQueue();
    })();
  }

  if (activeUploads === 0 && uploadCompleteCallback && uploadQueue.every(i => i.status === 'done' || i.status === 'failed' || i.status === 'cancelled')) {
    uploadCompleteCallback();
  }
}
// File besar dipecah jadi potongan supaya satu request tetap di bawah batas
// body Cloudflare (100 MB) dan tidak kena timeout origin (~100 s).
export const CHUNK_UPLOAD_MIN = 8 * 1024 * 1024;

async function startUpload(item, signal) {
  const res = await fetch(withScope('/api/files/upload/init'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: item.file.name,
      type: item.file.type,
      size: item.file.size,
      folderId: item.folderId || undefined,
      // clientKey tetap sama saat di-resume, jadi server memakai ulang sesi Drive
      // yang masih hidup alih-alih membuat sesi baru dari offset 0.
      clientKey: item.clientKey
    }),
    signal
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Upload failed: ${res.status}`);
  return res.json();
}

// fetch tak memberi progres unggah, jadi potongan dikirim lewat XHR supaya garis
// progres bergerak di dalam potongan, bukan melompat tiap 8 MB.
function putChunk(item, signal, uploadId, offset, end) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const onAbort = () => xhr.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    const done = () => signal.removeEventListener('abort', onAbort);

    let lastTime = Date.now();
    let lastLoaded = 0;
    xhr.upload.addEventListener('progress', (e) => {
      item.progress = Math.round(((offset + e.loaded) / item.file.size) * 100);
      const elapsed = (Date.now() - lastTime) / 1000;
      if (elapsed > 0.5) {
        item.speed = (e.loaded - lastLoaded) / elapsed;
        lastTime = Date.now();
        lastLoaded = e.loaded;
      }
      updateItemProgress(item);
    });

    xhr.addEventListener('load', () => {
      done();
      let body = {};
      try { body = JSON.parse(xhr.responseText); } catch { /* respons bukan JSON */ }
      resolve({ status: xhr.status, body });
    });
    xhr.addEventListener('error', () => { done(); reject(new Error('Network error')); });
    xhr.addEventListener('abort', () => { done(); reject(Object.assign(new Error('Cancelled'), { name: 'AbortError' })); });

    xhr.open('PUT', withScope(`/api/files/upload/chunk?uploadId=${encodeURIComponent(uploadId)}&offset=${offset}`));
    xhr.setRequestHeader('Content-Type', item.file.type || 'application/octet-stream');
    xhr.send(item.file.slice(offset, end));
  });
}

async function uploadChunked(item) {
  item.clientKey = item.clientKey || crypto.randomUUID();
  const ac = new AbortController();
  item._ac = ac;
  const { signal } = ac;

  // Sesi Drive bisa mati di tengah unggahan (server menjawab 410 dan membuangnya);
  // sekali percobaan ulang membuat sesi baru.
  for (let attempt = 0; attempt < 2; attempt++) {
    const { uploadId, chunkSize } = await startUpload(item, signal);
    item.uploadId = uploadId;
    saveState();

    const st = await fetch(withScope(`/api/files/upload/status?uploadId=${encodeURIComponent(uploadId)}`), { signal });
    if (!st.ok) {
      if (attempt === 0) continue;
      throw new Error('Upload session expired');
    }
    let offset = (await st.json()).received || 0;

    let lastTime = Date.now();
    let lastBytes = offset;
    let expired = false;
    while (offset < item.file.size) {
      if (item.status === 'cancelled') throw new Error('Cancelled');
      const end = Math.min(offset + chunkSize, item.file.size);
      const { status: chunkStatus, body } = await putChunk(item, signal, uploadId, offset, end);
      if (chunkStatus === 410) {
        expired = true;
        break;
      }
      if (chunkStatus < 200 || chunkStatus >= 300) throw new Error(body.error || `Upload failed: ${chunkStatus}`);
      if (body.id) {
        item.progress = 100;
        updateItemProgress(item);
        return body;
      }
      offset = typeof body.received === 'number' ? body.received : end;
      item.progress = Math.round((offset / item.file.size) * 100);
      const elapsed = (Date.now() - lastTime) / 1000;
      if (elapsed > 0.5) {
        item.speed = (offset - lastBytes) / elapsed;
        lastTime = Date.now();
        lastBytes = offset;
      }
      updateItemProgress(item);
    }
    if (!expired) throw new Error('Upload incomplete');
  }
  throw new Error('Upload session expired');
}

function uploadWithProgress(item) {
  if (item.file.size >= CHUNK_UPLOAD_MIN) return uploadChunked(item);
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    item._xhr = xhr;
    const formData = new FormData();
    formData.append('file', item.file);
    if (item.folderId) formData.append('folderId', item.folderId);

    let lastLoaded = 0;
    let lastTime = Date.now();

    xhr.upload.addEventListener('progress', (e) => {
      if (e.lengthComputable) {
        item.progress = Math.round((e.loaded / e.total) * 100);
        const now = Date.now();
        const elapsed = (now - lastTime) / 1000;
        if (elapsed > 0.5) {
          item.speed = (e.loaded - lastLoaded) / elapsed;
          lastLoaded = e.loaded;
          lastTime = now;
        }
        updateItemProgress(item);
      }
    });

    xhr.addEventListener('load', () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(JSON.parse(xhr.responseText));
      } else {
        try { reject(new Error(JSON.parse(xhr.responseText).error || `Upload failed: ${xhr.status}`)); }
        catch { reject(new Error(`Upload failed: ${xhr.status}`)); }
      }
    });

    xhr.addEventListener('error', () => reject(new Error('Network error')));
    xhr.addEventListener('abort', () => reject(new Error('Cancelled')));
    xhr.open('POST', withScope('/api/files/upload'));
    xhr.send(formData);
  });
}

// === Download Logic ===

async function startDownload(item, startByte = 0) {
  const controller = new AbortController();
  abortControllers.set(item.id, controller);

  try {
    const headers = {};
    if (startByte > 0) headers['Range'] = `bytes=${startByte}-`;

    const res = await fetch(withScope(`/api/files/${item.fileId}/download`), { signal: controller.signal, headers });
    if (!res.ok && res.status !== 206) throw new Error('Download failed');

    const total = parseInt(res.headers.get('content-length') || '0') + startByte;
    item.totalSize = total;
    const reader = res.body.getReader();
    const chunks = pausedDownloads.get(item.id) || [];
    let received = startByte;
    let lastTime = Date.now();
    let lastReceived = received;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      item.received = received;
      item.progress = total > 0 ? Math.round((received / total) * 100) : 0;

      const now = Date.now();
      const elapsed = (now - lastTime) / 1000;
      if (elapsed > 0.5) {
        item.speed = (received - lastReceived) / elapsed;
        lastReceived = received;
        lastTime = now;
      }

      updateItemProgress(item);
      notifyChange();
    }

    pausedDownloads.delete(item.id);

    const blob = new Blob(chunks);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = item.fileName;
    a.click();
    URL.revokeObjectURL(url);

    item.status = 'done';
    item.progress = 100;
    item.speed = 0;
  } catch (err) {
    if (err.name === 'AbortError') {
      if (item.status === 'paused') {
        // Keep chunks for resume
      } else {
        item.status = 'cancelled';
        pausedDownloads.delete(item.id);
      }
    } else {
      item.status = 'failed';
      item.error = err.message;
      pausedDownloads.delete(item.id);
    }
  }

  abortControllers.delete(item.id);
  saveState();
  renderPanel(true);
  notifyChange();
}

// === Transfer Controls ===

export function cancelTransfer(itemId) {
  // Download
  const controller = abortControllers.get(itemId);
  if (controller) {
    const dlItem = downloadQueue.find(i => i.id === itemId);
    if (dlItem) dlItem.status = 'cancelled';
    controller.abort();
    pausedDownloads.delete(itemId);
    renderPanel(true);
    notifyChange();
    return;
  }
  // Upload
  const uploadItem = uploadQueue.find(i => i.id === itemId);
  if (uploadItem) {
    if (uploadItem._xhr) uploadItem._xhr.abort();
    if (uploadItem._ac) uploadItem._ac.abort();
    uploadItem.status = 'cancelled';
    saveState();
    renderPanel(true);
    notifyChange();
  }
}

export function pauseTransfer(itemId) {
  const dlItem = downloadQueue.find(i => i.id === itemId && i.status === 'downloading');
  if (dlItem) {
    dlItem.status = 'paused';
    dlItem.speed = 0;
    const controller = abortControllers.get(itemId);
    if (controller) controller.abort();
    renderPanel(true);
    notifyChange();
    return;
  }
  // Hanya unggahan bertahap yang bisa dijeda: potongan yang belum terkirim hilang,
  // tapi potongan yang sudah masuk tersimpan di sesi Drive.
  const upItem = uploadQueue.find(i => i.id === itemId && i.status === 'uploading' && i.file.size >= CHUNK_UPLOAD_MIN);
  if (upItem) {
    upItem.status = 'paused';
    upItem.speed = 0;
    upItem._ac?.abort();
    saveState();
    renderPanel(true);
    notifyChange();
  }
}

export function resumeTransfer(itemId) {
  const dlItem = downloadQueue.find(i => i.id === itemId && i.status === 'paused');
  if (dlItem) {
    dlItem.status = 'downloading';
    startDownload(dlItem, dlItem.received || 0);
    renderPanel(true);
    notifyChange();
    return;
  }
  // Kembali ke antrean; uploadChunked mencari sesi Drive hidup lewat clientKey.
  const upItem = uploadQueue.find(i => i.id === itemId && i.status === 'paused');
  if (upItem) {
    if (!upItem.file) { pickResumeFile(upItem); return; }
    upItem.status = 'waiting';
    processUploadQueue();
    renderPanel(true);
    notifyChange();
  }
}

// === State Persistence ===

const PENDING_UPLOADS_KEY = 'udrive-pending-uploads';

// Hanya unggahan bertahap yang bisa dilanjutkan setelah browser ditutup: isi file
// sudah ada di sesi Drive, jadi yang perlu disimpan cuma kunci sesinya (browser
// tak boleh menyimpan byte file). Selesai/batal = entri hilang dari daftar ini.
function saveState() {
  const pending = uploadQueue
    .filter(i => i.clientKey && i.uploadId && ['waiting', 'uploading', 'paused'].includes(i.status))
    .map(i => ({
      clientKey: i.clientKey,
      uploadId: i.uploadId,
      name: i.file?.name || i.name,
      size: i.file?.size || i.size,
      folderId: i.folderId,
      progress: i.progress
    }));
  try { localStorage.setItem(PENDING_UPLOADS_KEY, JSON.stringify(pending)); } catch {}
}

export async function restorePendingUploads() {
  let saved = [];
  try { saved = JSON.parse(localStorage.getItem(PENDING_UPLOADS_KEY) || '[]'); } catch { return; }
  if (!Array.isArray(saved) || !saved.length) return;

  for (const p of saved) {
    if (!p?.clientKey || uploadQueue.some(i => i.clientKey === p.clientKey)) continue;
    let alive = false;
    let progress = 0;
    try {
      const res = await fetch(withScope(`/api/files/upload/status?uploadId=${encodeURIComponent(p.uploadId)}`));
      if (res.ok) {
        const st = await res.json();
        progress = p.size ? Math.round(((st.received || 0) / p.size) * 100) : 0;
        alive = true;
      }
    } catch {
      alive = true; // offline: biarkan, resume akan memakai sesi lama atau membuat baru
    }
    // Sesi sudah dibuang server (restart atau kedaluwarsa) → tak ada yang bisa dilanjutkan.
    if (!alive) continue;
    uploadQueue.push({
      id: Date.now() + Math.random(),
      file: null,
      name: p.name,
      size: p.size,
      folderId: p.folderId,
      clientKey: p.clientKey,
      uploadId: p.uploadId,
      type: 'upload',
      status: 'paused',
      progress,
      speed: 0,
      error: null
    });
  }

  saveState();
  renderPanel(true);
  notifyChange();
}

// Byte yang kurang diambil dari file yang dipilih ulang; nama + ukuran harus sama
// supaya potongan lama tidak tercampur isi file yang berbeda.
function pickResumeFile(item) {
  const input = document.createElement('input');
  input.type = 'file';
  input.id = 'resume-file-input';
  input.style.display = 'none';
  document.body.appendChild(input);
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    input.remove();
    if (!file) return;
    if (file.name !== item.name || file.size !== item.size) {
      item.status = 'failed';
      item.error = `Pilih file yang sama: ${item.name} (${formatSize(item.size)})`;
      saveState();
      renderPanel(true);
      notifyChange();
      return;
    }
    item.file = file;
    item.status = 'waiting';
    processUploadQueue();
    renderPanel(true);
    notifyChange();
  });
  input.click();
}

// === Shared ===

function notifyChange() {
  if (onChangeCallback) onChangeCallback(getTransferState());
  updateFloatingButton();
}

function updateItemProgress(item) {
  if (!panelEl || isMinimized || !panelVisible) return;
  const progressBar = panelEl.querySelector(`[data-progress-id="${item.id}"]`);
  const speedEl = panelEl.querySelector(`[data-speed-id="${item.id}"]`);
  if (progressBar) progressBar.style.width = `${item.progress}%`;
  if (speedEl) speedEl.textContent = formatSpeed(item.speed);
  const percentEl = panelEl.querySelector(`[data-percent-id="${item.id}"]`);
  if (percentEl) percentEl.textContent = `${item.progress}%`;

  const headerEl = panelEl.querySelector('#transfer-header-text');
  if (headerEl) headerEl.textContent = getHeaderText();

  // Sidebar dan halaman Transfers ikut bergerak, tapi jangan tiap frame.
  const now = Date.now();
  if (now - lastProgressNotify > 1000) {
    lastProgressNotify = now;
    notifyChange();
  }
}

function getHeaderText() {
  const all = getAllTransfers();
  const active = all.filter(i => ['uploading', 'downloading', 'waiting'].includes(i.status)).length;
  const completed = all.filter(i => i.status === 'done').length;
  const total = all.length;

  if (active === 0) {
    const failed = all.filter(i => i.status === 'failed').length;
    return `${completed} complete${failed ? `, ${failed} failed` : ''}`;
  }
  return `${completed}/${total} transfers`;
}

// === Panel Rendering ===

export function showPanel() {
  panelVisible = true;
  if (floatingBtn) { floatingBtn.remove(); floatingBtn = null; }
  renderPanel(true);
}

export function hidePanel() {
  panelVisible = false;
  panelRendered = false;
  if (panelEl) { panelEl.remove(); panelEl = null; }
  showFloatingButton();
}

function showFloatingButton() {
  if (floatingBtn) floatingBtn.remove();
  const all = getAllTransfers();
  if (all.length === 0) return;

  floatingBtn = document.createElement('button');
  floatingBtn.id = 'transfer-floating-btn';
  floatingBtn.className = 'fixed bottom-4 right-4 z-40 w-12 h-12 bg-blue-600 hover:bg-blue-700 text-white rounded-full shadow-lg flex items-center justify-center transition-colors';

  updateFloatingButtonContent();
  floatingBtn.addEventListener('click', showPanel);
  document.body.appendChild(floatingBtn);
}

function updateFloatingButton() {
  if (!floatingBtn || panelVisible) return;
  updateFloatingButtonContent();
}

function updateFloatingButtonContent() {
  if (!floatingBtn) return;
  const all = getAllTransfers();
  const active = all.filter(i => ['uploading', 'downloading', 'waiting'].includes(i.status)).length;

  floatingBtn.innerHTML = `
    <span class="material-icons-outlined text-xl">${active > 0 ? 'sync' : 'check_circle'}</span>
    ${active > 0 ? `<span class="absolute -top-1 -right-1 w-5 h-5 bg-red-500 text-white text-[10px] font-bold rounded-full flex items-center justify-center">${active}</span>` : ''}
  `;
}

function renderPanel(full = false) {
  if (!panelVisible) { showFloatingButton(); return; }

  const all = getAllTransfers();
  if (all.length === 0) return;

  if (!panelEl) {
    panelEl = document.createElement('div');
    panelEl.id = 'transfer-panel';
    panelEl.className = 'fixed bottom-4 right-4 z-40 w-96 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl shadow-2xl overflow-hidden flex flex-col';
    document.body.appendChild(panelEl);
    panelRendered = false;
  }

  if (!full && panelRendered) return;

  panelEl.innerHTML = `
    <div class="flex items-center justify-between px-3 py-2 border-b border-gray-200 dark:border-gray-700 select-none">
      <span id="transfer-header-text" class="text-sm font-medium">${getHeaderText()}</span>
      <div class="flex items-center">
        <button id="transfer-panel-toggle" class="btn-icon hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors" title="${isMinimized ? 'Expand' : 'Minimize'}">
          <span class="material-icons-outlined text-base">${isMinimized ? 'expand_less' : 'expand_more'}</span>
        </button>
        <button id="transfer-panel-hide" class="btn-icon hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors" title="Hide panel">
          <span class="material-icons-outlined text-base">close</span>
        </button>
      </div>
    </div>
    ${isMinimized ? '' : `
      <div class="max-h-72 overflow-auto">
        ${all.map(item => renderItem(item)).join('')}
      </div>
    `}
  `;

  panelRendered = true;

  panelEl.querySelector('#transfer-panel-toggle').addEventListener('click', (e) => {
    e.stopPropagation();
    isMinimized = !isMinimized;
    renderPanel(true);
  });

  panelEl.querySelector('#transfer-panel-hide').addEventListener('click', (e) => {
    e.stopPropagation();
    hidePanel();
  });

  panelEl.querySelectorAll('.btn-cancel-transfer').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      cancelTransfer(parseFloat(btn.dataset.id));
    });
  });

  panelEl.querySelectorAll('.btn-pause-transfer').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      pauseTransfer(parseFloat(btn.dataset.id));
    });
  });

  panelEl.querySelectorAll('.btn-resume-transfer').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      resumeTransfer(parseFloat(btn.dataset.id));
    });
  });
}

function renderItem(item) {
  let statusIcon = '', statusColor = '';

  switch (item.status) {
    case 'waiting': statusIcon = 'schedule'; statusColor = 'text-gray-400'; break;
    case 'uploading': statusIcon = 'upload'; statusColor = 'text-blue-500'; break;
    case 'downloading': statusIcon = 'download'; statusColor = 'text-green-500'; break;
    case 'transferring': statusIcon = 'swap_horiz'; statusColor = 'text-purple-500'; break;
    case 'paused': statusIcon = 'pause_circle'; statusColor = 'text-yellow-500'; break;
    case 'done': statusIcon = 'check_circle'; statusColor = 'text-green-500'; break;
    case 'failed': statusIcon = 'error'; statusColor = 'text-red-500'; break;
    case 'cancelled': statusIcon = 'cancel'; statusColor = 'text-gray-400'; break;
  }

  const isActive = ['uploading', 'downloading', 'waiting', 'transferring'].includes(item.status);
  const isPaused = item.status === 'paused';
  const isPausable = item.status === 'downloading' || (item.status === 'uploading' && (item.size || 0) >= CHUNK_UPLOAD_MIN);

  return `
    <div class="px-3 py-2 flex items-center gap-2 border-b border-gray-100 dark:border-gray-700 last:border-0">
      <span class="material-icons-outlined text-base ${statusColor}">${statusIcon}</span>
      <div class="flex-1 min-w-0">
        <div class="flex items-center justify-between">
          <p class="text-xs font-medium truncate max-w-[180px]">${escapeHtml(item.name)}</p>
          <span data-speed-id="${item.id}" class="text-[10px] text-gray-400 shrink-0 ml-1">${isActive ? formatSpeed(item.speed) : ''}</span>
        </div>
        ${isActive || isPaused ? `
          <div class="mt-1 h-1.5 rounded-full bg-gray-200 dark:bg-gray-700 overflow-hidden">
            <div data-progress-id="${item.id}" class="h-full rounded-full ${item.type === 'upload' ? 'bg-blue-500' : 'bg-green-500'} ${isPaused ? 'opacity-50' : ''} transition-all duration-300" style="width: ${item.progress}%"></div>
          </div>
          <div class="flex items-center justify-between mt-0.5">
            <span data-percent-id="${item.id}" class="text-[10px] text-gray-400">${item.progress}%</span>
            <span class="text-[10px] text-gray-400">${formatSize(item.size || item.totalSize || 0)}</span>
          </div>
        ` : ''}
        ${item.status === 'paused' && !item.file ? `<p class="text-[10px] text-amber-500 mt-0.5">Pilih file yang sama untuk melanjutkan</p>` : ''}
        ${item.status === 'failed' ? `<p class="text-[10px] text-red-500 mt-0.5">${escapeHtml(item.error)}</p>` : ''}
        ${item.status === 'cancelled' ? `<p class="text-[10px] text-gray-400 mt-0.5">Cancelled</p>` : ''}
      </div>
      <div class="flex items-center gap-0.5 shrink-0">
        ${isPausable ? `<button class="btn-pause-transfer btn-icon hover:bg-yellow-50 dark:hover:bg-yellow-900/20 text-yellow-500 transition-colors" data-id="${item.id}" title="Pause">
          <span class="material-icons-outlined text-sm">pause</span>
        </button>` : ''}
        ${isPaused ? `<button class="btn-resume-transfer btn-icon hover:bg-green-50 dark:hover:bg-green-900/20 text-green-500 transition-colors" data-id="${item.id}" title="Resume">
          <span class="material-icons-outlined text-sm">play_arrow</span>
        </button>` : ''}
        ${isActive || isPaused ? `<button class="btn-cancel-transfer btn-icon hover:bg-red-50 dark:hover:bg-red-900/20 text-red-500 transition-colors" data-id="${item.id}" title="Cancel">
          <span class="material-icons-outlined text-sm">close</span>
        </button>` : ''}
      </div>
    </div>
  `;
}

function formatSpeed(bytesPerSec) {
  if (!bytesPerSec || bytesPerSec <= 0) return '';
  if (bytesPerSec < 1024) return `${bytesPerSec.toFixed(0)} B/s`;
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(0)} KB/s`;
  return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
}

function formatSize(bytes) {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str || '';
  return div.innerHTML;
}
