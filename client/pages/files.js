import { api, uploadFile } from '../api.js';
import { getQueryParams } from '../router.js';
import { renderBreadcrumb } from '../components/breadcrumb.js';
import { showContextMenu, hideContextMenu } from '../components/context-menu.js';
import { showToast } from '../components/toast.js';
import { uploadDroppedEntries } from '../components/drop-upload.js';
import { addToUploadQueue, onUploadComplete, downloadBackground, downloadViaBrowser, addTransferOwnership } from '../components/transfer-panel.js';
import { renderSidebar } from '../components/sidebar.js';
import { hasPermission } from '../auth-state.js';
import { setDriveScope, withScope } from '../drive-scope.js';
import { formatDateTime } from '../time-utils.js';
import { formatStorage } from '../components/storage-bar.js';
import { escapeHtml, isTextType, isPreviewable, beautyKind, highlightCode, renderCsv, prettyJson, highlightJson, renderMarkdown } from '../lib/beautify.js';

let folderStack = [];
let currentFiles = [];
let folderFiles = [];
let searchActive = false;
const searchFolderTrail = new Map();
let selectedFiles = new Set();
let viewMode = localStorage.getItem('udrive-view-mode') || 'list';
let tabSize = Number(localStorage.getItem('udrive-tab-size')) || 4;

let clipboard = {
  files: [],
  action: null, // 'copy' or 'cut'
  sourceFolderId: null
};

function setClipboard(action) {
  const params = getQueryParams();
  clipboard = {
    files: [...selectedFiles].map(id => {
      const file = currentFiles.find(f => f.id === id);
      return { id, name: file?.name, mimeType: file?.mimeType };
    }),
    action,
    sourceFolderId: params.get('folderId') || null
  };
  showToast(`${clipboard.files.length} item(s) ${action === 'copy' ? 'copied' : 'cut'}`, 'info');
  updatePasteButton();
}

function updatePasteButton() {
  const btn = document.getElementById('btn-paste');
  if (!btn) return;
  if (clipboard.files.length > 0) {
    if (btn.tagName === 'SPAN') {
      const newBtn = document.createElement('button');
      newBtn.id = 'btn-paste';
      newBtn.className = 'btn-secondary';
      newBtn.innerHTML = '<span class="material-icons-outlined text-base md:text-lg">content_paste</span><span class="hidden sm:inline">Paste</span>';
      newBtn.addEventListener('click', pasteFiles);
      btn.replaceWith(newBtn);
    }
  } else {
    if (btn.tagName === 'BUTTON') {
      const placeholder = document.createElement('span');
      placeholder.id = 'btn-paste';
      placeholder.className = 'hidden';
      btn.replaceWith(placeholder);
    }
  }
}

// Item yang sedang di-drag di dalam halaman (file dari OS tak mengisi ini).
let draggingIds = null;
let moveInFlight = false; // ada proses pindah berjalan: cegah aksi ganda

// Pindahkan item ke folder tujuan lewat API move yang sama dengan Cut > Paste.
async function moveIntoFolder(ids, targetFolderId) {
  if (moveInFlight) return; // drop kedua saat proses jalan: diabaikan
  moveInFlight = true;
  const current = getQueryParams().get('folderId');
  const oldParentId = current && current !== 'root' ? current : undefined;
  const progress = showToast(`Memindahkan 0/${ids.length} item...`, 'info', 0);
  let moved = 0;
  let failed = 0;
  // Paralel maksimal 4 permintaan supaya banyak item tidak menunggu satu-satu.
  const queue = [...ids];
  const worker = async () => {
    while (queue.length) {
      const id = queue.shift();
      try {
        await api(`/api/files/${id}/move`, {
          method: 'POST',
          body: JSON.stringify({ newParentId: targetFolderId, oldParentId })
        });
        moved++;
      } catch (err) {
        failed++;
        showToast(`Failed: ${err.message}`, 'error');
      }
      progress.textContent = `Memindahkan ${moved + failed}/${ids.length} item...`;
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
  } finally {
    progress.remove();
    moveInFlight = false;
  }
  if (moved) showToast(`${moved} item(s) moved${failed ? `, ${failed} failed` : ''}`, failed ? 'error' : 'success');
  selectedFiles.clear();
  updateSelectionUI();
  await loadFiles(current);
  renderSidebar();
}

async function pasteFiles() {
  if (clipboard.files.length === 0) return;

  const params = getQueryParams();
  const destinationId = params.get('folderId') || null;

  let success = 0;
  for (const file of clipboard.files) {
    try {
      if (clipboard.action === 'copy') {
        await api(`/api/files/${file.id}/copy`, {
          method: 'POST',
          body: JSON.stringify({ destinationId })
        });
      } else {
        await api(`/api/files/${file.id}/move`, {
          method: 'POST',
          body: JSON.stringify({ newParentId: destinationId, oldParentId: clipboard.sourceFolderId })
        });
      }
      success++;
    } catch (err) {
      showToast(`Failed: ${err.message}`, 'error');
    }
  }

  showToast(`${success} item(s) pasted`, 'success');

  if (clipboard.action === 'cut') {
    clipboard = { files: [], action: null, sourceFolderId: null };
  }
  updatePasteButton();
  loadFiles(destinationId);
  renderSidebar();
}

// Mode Root Drive (#/root-drive): kelola isi satu akun di luar Shared Folder.
const ROOT_ACCOUNT_KEY = 'udrive-root-account';

function rootDriveMode() {
  return window.location.hash.startsWith('#/root-drive');
}

function rootDriveAccountId() {
  return getQueryParams().get('accountId');
}

// Alamat hash untuk folder tertentu, mengikuti mode halaman.
function hashFor(folderId) {
  if (rootDriveMode()) {
    const acc = rootDriveAccountId() ? `accountId=${rootDriveAccountId()}` : '';
    return `#/root-drive?${acc}${folderId ? `&folderId=${folderId}` : ''}`;
  }
  return folderId ? `#/?folderId=${folderId}` : '#/';
}

function stackKey() {
  return rootDriveMode() ? 'udrive-root-stack' : 'udrive-folder-stack';
}

function saveFolderStack() {
  sessionStorage.setItem(stackKey(), JSON.stringify(folderStack));
}

function loadFolderStack() {
  try {
    return JSON.parse(sessionStorage.getItem(stackKey())) || [];
  } catch {
    return [];
  }
}


function openPreview(fileId, name, mimeType, startInEdit = false) {
  const existing = document.getElementById('preview-modal');
  if (existing) existing.remove();

  const modal = document.createElement('div');
  modal.id = 'preview-modal';
  modal.className = 'fixed inset-0 z-50 bg-black/80';

  const text = isTextType(mimeType, name);
  const beauty = text ? beautyKind(mimeType, name) : null;
  const canEdit = text && hasPermission('drive:upload');
  const isImage = mimeType.startsWith('image/');
  const imageList = currentFiles.filter((f) => f.mimeType?.startsWith('image/'));
  let imageIndex = imageList.findIndex((f) => f.id === fileId);
  let editing = canEdit && startInEdit;
  let contentHtml = '';

  if (mimeType.startsWith('image/')) {
    contentHtml = `
      <div id="preview-image-wrap" class="w-full h-full flex items-center justify-center relative">
        <div id="preview-image-loading" class="absolute inset-0 flex items-center justify-center bg-black/80 hidden z-10">
          <div class="flex flex-col items-center gap-2">
            <div class="w-10 h-10 border-4 border-white/30 border-t-white rounded-full animate-spin"></div>
            <span class="text-xs text-white">Loading…</span>
          </div>
        </div>
        <img id="preview-image" src="${withScope(`/api/files/${fileId}/preview`)}" alt="${escapeAttr(name)}" class="w-full h-full object-contain">
      </div>`;
  } else if (mimeType.startsWith('video/')) {
    contentHtml = `<video src="${withScope(`/api/files/${fileId}/preview`)}" controls preload="metadata" class="w-full h-full object-contain"></video>`;
  } else if (mimeType === 'application/pdf') {
    contentHtml = `<iframe src="${withScope(`/api/files/${fileId}/preview`)}" title="${escapeAttr(name)}" class="w-full h-full border-0 bg-white"></iframe>`;
  } else if (text) {
    contentHtml = `
      <div class="bg-white dark:bg-gray-800 w-full h-full relative">
        <textarea id="text-preview-content" spellcheck="false" placeholder="Loading…"
          class="w-full h-full resize-none overflow-auto p-4 text-sm font-mono leading-relaxed text-gray-800 dark:text-gray-200 bg-transparent focus:outline-none"></textarea>
        <div id="text-preview-rendered" class="hidden absolute inset-0 overflow-auto px-6 py-5 md-body"></div>
      </div>
    `;
  }

  modal.innerHTML = `
    <div class="absolute inset-0 flex flex-col">
      <div class="flex items-center justify-between gap-2 px-3 py-1.5 bg-black/80 text-white shrink-0">
        <p class="truncate text-xs font-medium"><span id="preview-name">${escapeHtml(name)}</span><span id="preview-dirty" class="hidden text-amber-300 ml-2" title="Unsaved changes">●</span></p>
        <div class="flex items-center gap-1 shrink-0">
          ${isImage && imageList.length > 1 ? `<button id="preview-prev" class="btn-icon hover:bg-white/10 text-white transition-colors" title="Previous image" ${imageIndex <= 0 ? 'disabled' : ''}>
            <span class="material-icons-outlined text-lg">chevron_left</span>
          </button>` : ''}
          ${isImage && imageList.length > 1 ? `<button id="preview-next" class="btn-icon hover:bg-white/10 text-white transition-colors" title="Next image" ${imageIndex < 0 || imageIndex >= imageList.length - 1 ? 'disabled' : ''}>
            <span class="material-icons-outlined text-lg">chevron_right</span>
          </button>` : ''}
          ${beauty ? `<button id="preview-format" class="btn-icon hover:bg-white/10 text-white transition-colors" title="Plain text">
            <span class="material-icons-outlined text-lg">code</span>
          </button>` : ''}
          ${canEdit ? `<button id="preview-toggle" class="btn-icon hover:bg-white/10 text-white transition-colors" title="Edit mode">
            <span class="material-icons-outlined text-lg">edit</span>
          </button>` : ''}
          ${canEdit ? `<select id="preview-tab-size" title="Tab size" aria-label="Tab size"
            class="hidden bg-transparent text-white text-xs border border-white/20 rounded px-1 py-0.5 focus:outline-none">
            ${[2, 4, 8].map((n) => `<option value="${n}" class="text-gray-900">${n}</option>`).join('')}
          </select>` : ''}
          ${canEdit ? `<button id="preview-save" class="btn-icon hover:bg-white/10 text-white transition-colors hidden" title="Save (Ctrl+S)" disabled>
            <span class="material-icons-outlined text-lg">save</span>
          </button>` : ''}
          <button id="preview-close" class="btn-icon hover:bg-white/10 text-white transition-colors" title="Close">
            <span class="material-icons-outlined text-lg">close</span>
          </button>
        </div>
      </div>
      <div class="preview-content relative flex-1 min-h-0" onclick="event.stopPropagation()">
        ${contentHtml}
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  let dirty = false;
  const setDirty = (value) => {
    dirty = value;
    modal.querySelector('#preview-dirty')?.classList.toggle('hidden', !value);
    const btn = modal.querySelector('#preview-save');
    if (btn) {
      btn.disabled = !value;
      btn.classList.toggle('hidden', !editing && !value);
    }
  };

  const showImage = (newFileId) => {
    const item = imageList.find((f) => f.id === newFileId);
    if (!item) return;
    imageIndex = imageList.findIndex((f) => f.id === newFileId);
    const img = modal.querySelector('#preview-image');
    const loading = modal.querySelector('#preview-image-loading');
    if (img) {
      // URL polos: file yang sama dipakai dari cache, file lain beda URL.
      img.src = withScope(`/api/files/${newFileId}/preview`);
      img.alt = escapeAttr(item.name);
      img.style.opacity = '0.4';
      if (loading) loading.classList.remove('hidden');
      img.onload = () => {
        img.style.opacity = '1';
        if (loading) loading.classList.add('hidden');
      };
      img.onerror = () => {
        img.style.opacity = '1';
        if (loading) loading.classList.add('hidden');
      };
    }
    const nameSpan = document.getElementById('preview-name');
    if (nameSpan) nameSpan.textContent = item.name;
    const prevBtn = document.getElementById('preview-prev');
    const nextBtn = document.getElementById('preview-next');
    if (prevBtn) prevBtn.disabled = imageIndex <= 0;
    if (nextBtn) nextBtn.disabled = imageIndex < 0 || imageIndex >= imageList.length - 1;
  };

  const closeModal = () => {
    if (dirty && !confirm('Discard unsaved changes?')) return;
    modal.remove();
  };

  modal.querySelector('#preview-close').addEventListener('click', (e) => {
    e.stopPropagation();
    closeModal();
  });
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeModal();
  });
  document.getElementById('preview-prev')?.addEventListener('click', () => {
    if (imageIndex > 0) showImage(imageList[imageIndex - 1].id);
  });
  document.getElementById('preview-next')?.addEventListener('click', () => {
    if (imageIndex >= 0 && imageIndex < imageList.length - 1) showImage(imageList[imageIndex + 1].id);
  });
  document.addEventListener('keydown', function handler(e) {
    if (e.key === 'Escape' && document.getElementById('preview-modal')) {
      closeModal();
      if (!document.getElementById('preview-modal')) document.removeEventListener('keydown', handler);
    } else if (isImage && imageList.length > 1 && imageIndex >= 0) {
      if (e.key === 'ArrowLeft' && imageIndex > 0) {
        e.preventDefault();
        showImage(imageList[imageIndex - 1].id);
      } else if (e.key === 'ArrowRight' && imageIndex < imageList.length - 1) {
        e.preventDefault();
        showImage(imageList[imageIndex + 1].id);
      }
    }
  });

  if (text) {
    const area = modal.querySelector('#text-preview-content');
    const rendered = modal.querySelector('#text-preview-rendered');
    const toggle = modal.querySelector('#preview-toggle');
    const formatBtn = modal.querySelector('#preview-format');
    const tabSel = modal.querySelector('#preview-tab-size');
    const saveBtn = modal.querySelector('#preview-save');
    let beautified = !!beauty;

    const paint = () => {
      if (!beautified) { rendered.innerHTML = ''; return; }
      if (beauty === 'markdown') rendered.innerHTML = renderMarkdown(area.value);
      else if (beauty === 'csv') rendered.innerHTML = renderCsv(area.value, /\.tsv$/i.test(name) ? '\t' : ',');
      else if (beauty === 'code') rendered.innerHTML = `<pre class="p-4 text-[13px] font-mono leading-relaxed whitespace-pre-wrap break-words">${highlightCode(area.value)}</pre>`;
      else rendered.innerHTML = `<pre class="p-4 text-sm font-mono whitespace-pre-wrap break-words">${highlightJson(area.value)}</pre>`;
    };

    const applyMode = () => {
      const showRendered = beautified && !editing;
      area.readOnly = !editing;
      area.classList.toggle('hidden', showRendered);
      rendered.classList.toggle('hidden', !showRendered);
      if (toggle) {
        toggle.title = editing ? 'Preview mode' : 'Edit mode';
        toggle.querySelector('span').textContent = editing ? 'visibility' : 'edit';
      }
      if (formatBtn) {
        formatBtn.title = beautified ? 'Plain text' : 'Beautified view';
        formatBtn.querySelector('span').textContent = beautified ? 'code' : 'notes';
      }
      if (tabSel) {
        tabSel.classList.toggle('hidden', !editing);
        tabSel.value = String(tabSize);
      }
      // Save stays reachable while there are unsaved changes, even in preview.
      if (saveBtn) saveBtn.classList.toggle('hidden', !editing && !dirty);
    };

    area.readOnly = true;

    // Isi lama tak akan terpakai: server membandingkan ETag (md5) dengan Drive.
    fetch(withScope(`/api/files/${fileId}/preview`))
      .then(res => {
        if (!res.ok) throw new Error('Failed to load file');
        return res.text();
      })
      .then(content => {
        area.value = content;
        area.placeholder = '';
        paint();
        applyMode();
        if (editing) area.focus();
      })
      .catch(err => {
        area.value = `Error: ${err.message}`;
      });

    area.addEventListener('input', () => setDirty(true));

    // Tab indents inside the editor instead of moving focus; Shift+Tab outdents.
    area.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab' || area.readOnly) return;
      e.preventDefault();
      const indent = ' '.repeat(tabSize);
      const start = area.selectionStart;
      const end = area.selectionEnd;
      const lineStart = area.value.lastIndexOf('\n', start - 1) + 1;

      if (e.shiftKey) {
        const chunk = area.value.slice(lineStart, end).replace(new RegExp(`^ {1,${tabSize}}`, 'gm'), '');
        area.setRangeText(chunk, lineStart, end, 'select');
      } else if (start === end) {
        area.setRangeText(indent, start, end, 'end');
      } else {
        const chunk = area.value.slice(lineStart, end).replace(/^/gm, indent);
        area.setRangeText(chunk, lineStart, end, 'select');
      }
      setDirty(true);
    });

    tabSel?.addEventListener('change', () => {
      tabSize = Number(tabSel.value) || 4;
      localStorage.setItem('udrive-tab-size', String(tabSize));
    });

    formatBtn?.addEventListener('click', () => {
      beautified = !beautified;
      paint();
      applyMode();
    });

    toggle?.addEventListener('click', () => {
      editing = !editing;
      applyMode();
      if (editing) area.focus();
    });

    const save = async () => {
      const btn = modal.querySelector('#preview-save');
      if (!btn || btn.disabled) return;
      btn.disabled = true;
      try {
        await api(`/api/files/${fileId}/content`, {
          method: 'PUT',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: area.value
        });
        setDirty(false);
        paint();
        showToast('File saved', 'success');
      } catch (err) {
        showToast(err.message, 'error');
        btn.disabled = false;
      }
    };

    modal.querySelector('#preview-save')?.addEventListener('click', save);
    area.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        save();
      }
    });
  }
}

function getFileIcon(mimeType) {
  if (mimeType === 'application/vnd.google-apps.folder') return 'folder';
  if (mimeType === 'application/vnd.google-apps.shortcut') return 'shortcut';
  if (mimeType?.startsWith('image/')) return 'image';
  if (mimeType?.startsWith('video/')) return 'movie';
  if (mimeType?.startsWith('audio/')) return 'audio_file';
  if (mimeType?.includes('pdf')) return 'picture_as_pdf';
  if (mimeType?.includes('spreadsheet') || mimeType?.includes('excel')) return 'table_chart';
  if (mimeType?.includes('document') || mimeType?.includes('word')) return 'description';
  if (mimeType?.includes('presentation') || mimeType?.includes('powerpoint')) return 'slideshow';
  if (mimeType?.includes('zip') || mimeType?.includes('archive') || mimeType?.includes('compressed')) return 'folder_zip';
  return 'insert_drive_file';
}

function getFileIconColor(mimeType) {
  if (mimeType === 'application/vnd.google-apps.folder') return 'text-gray-500 dark:text-gray-400';
  if (mimeType === 'application/vnd.google-apps.shortcut') return 'text-gray-500 dark:text-gray-400';
  if (mimeType?.startsWith('image/')) return 'text-red-500';
  if (mimeType?.startsWith('video/')) return 'text-red-600';
  if (mimeType?.includes('pdf')) return 'text-red-500';
  if (mimeType?.includes('spreadsheet') || mimeType?.includes('excel')) return 'text-green-600';
  if (mimeType?.includes('document') || mimeType?.includes('word')) return 'text-blue-600';
  if (mimeType?.includes('presentation') || mimeType?.includes('powerpoint')) return 'text-yellow-600';
  return 'text-gray-400';
}

function formatFileSize(bytes) {
  if (!bytes || bytes === '0') return '—';
  const size = parseInt(bytes);
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  return `${(size / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

let sortKey = localStorage.getItem('udrive-sort-key') || 'name';
let sortDir = localStorage.getItem('udrive-sort-dir') || 'asc';

// Drive-style ordering: folders first, then the chosen column.
function sortFiles(files) {
  const cmp = {
    name: (a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'id', { numeric: true, sensitivity: 'base' }),
    modified: (a, b) => new Date(a.modifiedTime || 0) - new Date(b.modifiedTime || 0),
    size: (a, b) => (Number(a.size) || 0) - (Number(b.size) || 0)
  }[sortKey] || (() => 0);
  const dir = sortDir === 'desc' ? -1 : 1;
  return [...files].sort((a, b) => {
    const af = a.mimeType === 'application/vnd.google-apps.folder' ? 0 : 1;
    const bf = b.mimeType === 'application/vnd.google-apps.folder' ? 0 : 1;
    if (af !== bf) return af - bf;
    return cmp(a, b) * dir;
  });
}

function clearSelection() {
  selectedFiles.clear();
  updateSelectionUI();
}

function toggleSelection(fileId) {
  if (selectedFiles.has(fileId)) {
    selectedFiles.delete(fileId);
  } else {
    selectedFiles.add(fileId);
  }
  updateSelectionUI();
}

function selectAll() {
  if (selectedFiles.size === currentFiles.length) {
    selectedFiles.clear();
  } else {
    currentFiles.forEach(f => selectedFiles.add(f.id));
  }
  updateSelectionUI();
}

function updateSelectionUI() {
  document.querySelectorAll('.file-item').forEach(row => {
    const id = row.dataset.id;
    if (selectedFiles.has(id)) {
      row.classList.add('selected');
    } else {
      row.classList.remove('selected');
    }
    const check = row.querySelector('.row-check');
    if (check) check.checked = selectedFiles.has(id);
  });

  const allCheck = document.getElementById('select-all-check');
  if (allCheck) {
    allCheck.checked = selectedFiles.size > 0 && selectedFiles.size === currentFiles.length;
    allCheck.indeterminate = selectedFiles.size > 0 && selectedFiles.size < currentFiles.length;
  }

  const bulkBar = document.getElementById('bulk-actions');
  if (bulkBar) {
    if (selectedFiles.size >= 2) {
      bulkBar.classList.remove('hidden');
      bulkBar.querySelector('.selected-count').textContent = `${selectedFiles.size} selected`;
    } else {
      bulkBar.classList.add('hidden');
    }
  }
}

// Folder induk tersedia? Stack kosong tapi URL menyebut folder = deep link,
// jadi ".." tetap ditawarkan dan kembali ke akar.
function hasParentFolder() {
  return !searchActive && (folderStack.length > 0 || !!getQueryParams().get('folderId'));
}

// Folder induk: entri sebelumnya di stack, atau akar drive. Di Root Drive akar
// akun dipanggil 'root' oleh API Drive.
function parentFolderId() {
  if (folderStack.length > 1) return folderStack[folderStack.length - 2].id;
  return rootDriveMode() ? 'root' : null;
}

// Go one level up: previous folder in the stack, or the drive root.
function goUpFolder() {
  const parent = parentFolderId();
  window.location.hash = hashFor(parent === 'root' ? null : parent);
}

// Opening a folder from search results must rebuild the breadcrumb from the
// folder's real ancestors, not just append it under "My Drive".
function navigateToFolder(id, name) {
  const trail = searchActive ? searchFolderTrail.get(id) : null;
  if (trail) {
    folderStack = [...trail, { id, name }];
  } else {
    folderStack.push({ id, name });
  }
  saveFolderStack();
  window.location.hash = hashFor(id);
}

async function loadFiles(folderId) {
  const main = document.getElementById('main-content');
  // accountId ditambahkan otomatis oleh withScope() di api.js.
  const params = rootDriveMode()
    ? `?root=1${folderId ? `&folderId=${folderId}` : ''}`
    : (folderId ? `?folderId=${folderId}` : '');

  try {
    folderFiles = await api(`/api/files${params}`);
    currentFiles = folderFiles;
    searchActive = false;
    const searchInput = document.getElementById('file-search');
    if (searchInput) searchInput.value = '';
    selectedFiles.clear();
    renderFileList(main, folderId);
  } catch (err) {
    main.querySelector('.file-list-container').innerHTML = `
      <div class="flex flex-col items-center justify-center h-full text-gray-500 dark:text-gray-400">
        <span class="material-icons-outlined text-5xl mb-3">cloud_off</span>
        <p class="text-lg font-medium">Cannot load files</p>
        <p class="text-sm mt-1">${err.message}</p>
      </div>
    `;
  }
}

function renderFileList(main, folderId) {
  const container = main.querySelector('.file-list-container');

  currentFiles = sortFiles(currentFiles);

  const countEl = document.getElementById('file-count');
  if (countEl) countEl.textContent = `${currentFiles.length} ${currentFiles.length === 1 ? 'item' : 'items'}`;

  // Folder kosong tetap punya baris ".." supaya bisa keluar.
  if (currentFiles.length === 0 && !hasParentFolder()) {
    container.innerHTML = `
      <div class="flex flex-col items-center justify-center h-full text-gray-500 dark:text-gray-400">
        <span class="material-icons-outlined text-5xl mb-3">${searchActive ? 'search_off' : 'folder_open'}</span>
        <p class="text-lg font-medium">${searchActive ? 'No files match' : 'This folder is empty'}</p>
        <p class="text-sm mt-1">${searchActive ? 'Try a different keyword' : 'Upload files or create a folder to get started'}</p>
      </div>
    `;
    return;
  }

  if (viewMode === 'grid') {
    renderGridView(container);
  } else {
    renderListView(container);
  }
}

function renderListView(container) {
  const sortIcon = (key) => sortKey === key
    ? `<span class="material-icons-outlined text-[14px] align-middle">${sortDir === 'asc' ? 'arrow_upward' : 'arrow_downward'}</span>`
    : '';
  const sortableTh = (key, extra, label) => `<th class="pb-3 pt-2 ${extra} cursor-pointer select-none hover:text-gray-700 dark:hover:text-gray-200 sticky top-0 bg-white dark:bg-gray-900 z-[5]" data-sort="${key}">${label} ${sortIcon(key)}</th>`;

  container.innerHTML = `
    <div class="overflow-x-auto">
      <table class="w-full table-fixed border-collapse">
        <thead>
          <tr class="text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider border-b border-gray-200 dark:border-gray-700">
            <th class="pb-3 pt-2 w-10 pl-4 sticky top-0 bg-white dark:bg-gray-900 z-[5]">
              <input id="select-all-check" type="checkbox" class="h-4 w-4 align-middle accent-blue-600 cursor-pointer" title="Select all">
            </th>
            ${sortableTh('name', '', 'Name')}
            ${sortableTh('modified', 'w-32 hidden md:table-cell', 'Modified')}
            ${sortableTh('size', 'w-20 hidden sm:table-cell', 'Size')}
            <th class="pb-3 pt-2 pr-4 w-10 sticky top-0 bg-white dark:bg-gray-900 z-[5]"></th>
          </tr>
        </thead>
      <tbody>
        ${hasParentFolder() ? `
        <tr class="file-up group border-b border-gray-100 dark:border-gray-800 cursor-pointer select-none hover:bg-gray-50 dark:hover:bg-gray-800/50" title="Back to previous folder">
          <td class="py-2 pl-4"></td>
          <td class="py-2">
            <div class="flex items-center gap-3 text-gray-500 dark:text-gray-400">
              <span class="material-icons-outlined text-2xl shrink-0">arrow_upward</span>
              <div class="min-w-0"><p class="text-sm font-medium truncate">..</p></div>
            </div>
          </td>
          <td class="py-2 text-sm text-gray-400 dark:text-gray-500 hidden md:table-cell">—</td>
          <td class="py-2 text-sm text-gray-400 dark:text-gray-500 hidden sm:table-cell">—</td>
          <td class="py-2 pr-4"></td>
        </tr>` : ''}
        ${currentFiles.map(file => {
          const targetId = file.shortcutDetails?.targetId || '';
          const targetMime = file.shortcutDetails?.targetMimeType || '';
          return `
          <tr class="file-item group border-b border-gray-100 dark:border-gray-800 cursor-pointer select-none"
              data-id="${file.id}" data-name="${escapeAttr(file.name)}" data-mime="${file.mimeType}" data-target-id="${targetId}" data-target-mime="${targetMime}">
            <td class="py-2 pl-4">
              <input type="checkbox" class="row-check h-4 w-4 align-middle accent-blue-600 cursor-pointer">
            </td>
            <td class="py-2">
              <div class="flex items-center gap-3">
                <span class="material-icons-outlined text-2xl shrink-0 ${getFileIconColor(file.mimeType)}">${getFileIcon(file.mimeType)}</span>
                <div class="min-w-0">
                  <p class="text-sm font-medium truncate">${escapeHtml(file.name)}</p>
                  ${file.path ? `<p class="text-[11px] text-gray-400 dark:text-gray-500 truncate">${escapeHtml(file.path)}</p>` : ''}
                </div>
              </div>
            </td>
            <td class="py-2 text-sm text-gray-500 dark:text-gray-400 hidden md:table-cell">${formatDateTime(file.modifiedTime)}</td>
            <td class="py-2 text-sm text-gray-500 dark:text-gray-400 hidden sm:table-cell">${file.mimeType === 'application/vnd.google-apps.folder' ? '—' : formatFileSize(file.size)}</td>
            <td class="py-2 pr-4">
              <button class="file-more-btn btn-icon hover:bg-gray-200 dark:hover:bg-gray-700 opacity-100 md:opacity-0 md:group-hover:opacity-100 focus-visible:opacity-100">
                <span class="material-icons-outlined text-lg">more_vert</span>
              </button>
            </td>
          </tr>
        `;}).join('')}
      </tbody>
      </table>
    </div>
  `;

  bindFileEvents(container);
}


function renderGridView(container) {
  container.innerHTML = `
    <div class="grid relative grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-2 md:gap-3">
      ${hasParentFolder() ? `
        <div class="file-up group relative flex flex-col overflow-hidden rounded-xl border border-dashed border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 hover:border-blue-300 dark:hover:border-blue-700 transition-all cursor-pointer select-none" title="Back to previous folder">
          <div class="relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden bg-gray-50 dark:bg-gray-800/60">
            <span class="material-icons-outlined text-5xl text-gray-400 dark:text-gray-500">arrow_upward</span>
          </div>
          <div class="min-w-0 px-2.5 py-2">
            <p class="text-xs font-medium leading-snug">..</p>
            <p class="text-[11px] text-gray-400 dark:text-gray-500 mt-1 truncate">Back</p>
          </div>
        </div>` : ''}
      ${currentFiles.map(file => {
        const isImage = file.mimeType?.startsWith('image/');
        const targetId = file.shortcutDetails?.targetId || '';
        const targetMime = file.shortcutDetails?.targetMimeType || '';
        const thumbnail = isImage
          ? `<div class="thumb-container absolute inset-0 flex items-center justify-center" data-file-id="${file.id}">
              <span class="material-icons-outlined text-4xl text-gray-300 dark:text-gray-600 thumb-placeholder">image</span>
            </div>`
          : `<span class="material-icons-outlined text-5xl ${getFileIconColor(file.mimeType)}">${getFileIcon(file.mimeType)}</span>`;

        return `
        <div class="file-item group relative flex flex-col overflow-hidden rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 hover:shadow-md hover:border-blue-300 dark:hover:border-blue-700 transition-all cursor-pointer select-none"
             data-id="${file.id}" data-name="${escapeAttr(file.name)}" data-mime="${file.mimeType}" data-target-id="${targetId}" data-target-mime="${targetMime}"
             title="${escapeAttr(file.name)}">
          <div class="relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden bg-gray-50 dark:bg-gray-800/60">
            ${thumbnail}
            <input type="checkbox" class="row-check absolute top-2 left-2 h-4 w-4 accent-blue-600 cursor-pointer bg-white dark:bg-gray-900 rounded shadow-sm opacity-100 md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100 md:checked:opacity-100">
            <button class="file-more-btn btn-icon absolute top-1.5 right-1.5 hover:bg-gray-100 dark:hover:bg-gray-800 shadow-sm opacity-100 md:opacity-0 md:group-hover:opacity-100 focus-visible:opacity-100">
              <span class="material-icons-outlined text-base leading-none">more_vert</span>
            </button>
          </div>
          <div class="min-w-0 px-2.5 py-2">
            <p class="text-xs font-medium leading-snug line-clamp-2 break-words min-h-[2.25rem]">${escapeHtml(file.name)}</p>
            <p class="text-[11px] text-gray-400 dark:text-gray-500 mt-1 truncate">${file.mimeType === 'application/vnd.google-apps.folder' ? 'Folder' : formatFileSize(file.size)}</p>
          </div>
        </div>
      `;
      }).join('')}
    </div>
  `;

  bindFileEvents(container);
  initThumbnailLazyLoad(container);
  initMarqueeSelection(container);
}

function initMarqueeSelection(container) {
  const grid = container.querySelector('.grid');
  if (!grid) return;

  let start = null;
  let box = null;
  let additive = false;

  grid.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.target.closest('.file-item, button')) return;
    additive = e.ctrlKey || e.metaKey || e.shiftKey;
    start = { x: e.clientX, y: e.clientY };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    e.preventDefault();
  });

  function onMove(e) {
    if (!start) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    if (!box && Math.hypot(dx, dy) < 4) return;

    const gridRect = grid.getBoundingClientRect();
    if (!box) {
      box = document.createElement('div');
      box.className = 'absolute z-20 rounded border border-blue-500/70 bg-blue-500/10 pointer-events-none';
      grid.appendChild(box);
      if (!additive) clearSelection();
    }

    const left = Math.min(e.clientX, start.x);
    const top = Math.min(e.clientY, start.y);
    const width = Math.abs(dx);
    const height = Math.abs(dy);

    box.style.left = `${left - gridRect.left}px`;
    box.style.top = `${top - gridRect.top}px`;
    box.style.width = `${width}px`;
    box.style.height = `${height}px`;

    const hit = new Set(additive ? selectedFiles : []);
    grid.querySelectorAll('.file-item').forEach(el => {
      const r = el.getBoundingClientRect();
      if (r.left < left + width && r.right > left && r.top < top + height && r.bottom > top) {
        hit.add(el.dataset.id);
      }
    });
    selectedFiles.clear();
    hit.forEach(id => selectedFiles.add(id));
    updateSelectionUI();
  }

  function onUp() {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    if (box) {
      box.remove();
      box = null;
      selectionMode = selectedFiles.size > 0;
    }
    start = null;
  }
}

function initThumbnailLazyLoad(container) {
  const thumbContainers = container.querySelectorAll('.thumb-container');
  if (thumbContainers.length === 0) return;

  const observer = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
      if (entry.isIntersecting) {
        const el = entry.target;
        const fileId = el.dataset.fileId;
        loadThumbnail(el, fileId);
        observer.unobserve(el);
      }
    });
  }, { rootMargin: '100px' });

  thumbContainers.forEach(el => observer.observe(el));
}

function loadThumbnail(container, fileId) {
  const img = new Image();
  img.className = 'w-full h-full object-cover';
  img.decoding = 'async';
  img.draggable = false; // drag dimulai dari kartu, bukan dari gambarnya

  img.onload = () => {
    container.innerHTML = '';
    container.appendChild(img);
  };

  img.onerror = () => {
    // Keep placeholder icon on failure
  };

  img.src = withScope(`/api/files/${fileId}/thumbnail?size=200`);
}

let lastClickedIndex = -1;
let selectionMode = false;

function bindFileEvents(container) {
  const fileItems = container.querySelectorAll('.file-item');

  const upRow = container.querySelector('.file-up');
  if (upRow) {
    upRow.addEventListener('click', goUpFolder);
    // ".." juga jadi sasaran drop: item pindah ke folder induk.
    if (hasPermission('drive:move')) {
      upRow.addEventListener('dragover', (e) => {
        if (!draggingIds) return; // file dari OS: biarkan drop zone yang menangani
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'move';
        upRow.classList.add('ring-2', 'ring-blue-400', 'ring-inset');
      });
      upRow.addEventListener('dragleave', () => {
        upRow.classList.remove('ring-2', 'ring-blue-400', 'ring-inset');
      });
      upRow.addEventListener('drop', async (e) => {
        if (!draggingIds) return;
        e.preventDefault();
        e.stopPropagation();
        upRow.classList.remove('ring-2', 'ring-blue-400', 'ring-inset');
        const ids = draggingIds;
        const dest = parentFolderId();
        draggingIds = null;
        if (ids.length && !ids.includes(dest)) await moveIntoFolder(ids, dest);
      });
    }
  }

  fileItems.forEach((row, index) => {
    let longPressTimer = null;

    row.addEventListener('dblclick', () => {
      if (selectionMode) return;
      const mime = row.dataset.mime;
      const id = row.dataset.id;
      const name = row.dataset.name;
      const targetId = row.dataset.targetId;
      const targetMime = row.dataset.targetMime;

      if (mime === 'application/vnd.google-apps.folder') {
        navigateToFolder(id, name);
      } else if (mime === 'application/vnd.google-apps.shortcut' && targetMime === 'application/vnd.google-apps.folder') {
        navigateToFolder(targetId, name);
      } else if (mime === 'application/vnd.google-apps.shortcut' && targetMime && isPreviewable(targetMime, name)) {
        openPreview(targetId, name, targetMime);
      } else if (isPreviewable(mime, name)) {
        openPreview(id, name, mime);
      }
    });

    // Drag & drop antar folder. Saat baris yang di-drag ikut terseleksi, seluruh
    // seleksi ikut pindah.
    if (hasPermission('drive:move')) {
      row.draggable = true;
      row.addEventListener('dragstart', (e) => {
        if (moveInFlight) { e.preventDefault(); return; }
        draggingIds = selectedFiles.has(row.dataset.id) ? [...selectedFiles] : [row.dataset.id];
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', draggingIds.join(','));
      });
      row.addEventListener('dragend', () => { draggingIds = null; });
    }

    if (row.dataset.mime === 'application/vnd.google-apps.folder') {
      row.addEventListener('dragover', (e) => {
        if (!draggingIds) return; // file dari OS: biarkan drop zone yang menangani
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'move';
        row.classList.add('ring-2', 'ring-blue-400', 'ring-inset');
      });
      row.addEventListener('dragleave', () => {
        row.classList.remove('ring-2', 'ring-blue-400', 'ring-inset');
      });
      row.addEventListener('drop', async (e) => {
        if (!draggingIds) return;
        e.preventDefault();
        e.stopPropagation();
        row.classList.remove('ring-2', 'ring-blue-400', 'ring-inset');
        // Folder tak bisa dipindah ke dalam dirinya sendiri.
        const ids = draggingIds.filter((id) => id !== row.dataset.id);
        draggingIds = null;
        if (ids.length) await moveIntoFolder(ids, row.dataset.id);
      });
    }

    // Long press for touch devices
    row.addEventListener('touchstart', (e) => {
      longPressTimer = setTimeout(() => {
        longPressTimer = null;
        selectionMode = true;
        toggleSelection(row.dataset.id);
        lastClickedIndex = index;
      }, 500);
    }, { passive: true });

    row.addEventListener('touchend', () => {
      if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
    });

    row.addEventListener('touchmove', () => {
      if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
    });

    row.addEventListener('click', (e) => {
      if (e.target.closest('.file-more-btn')) return;

      if (selectionMode) {
        e.preventDefault();
        toggleSelection(row.dataset.id);
        lastClickedIndex = index;
        if (selectedFiles.size === 0) selectionMode = false;
        return;
      }

      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        selectionMode = true;
        toggleSelection(row.dataset.id);
        lastClickedIndex = index;
      } else if (e.shiftKey && lastClickedIndex >= 0) {
        e.preventDefault();
        const start = Math.min(lastClickedIndex, index);
        const end = Math.max(lastClickedIndex, index);
        selectedFiles.clear();
        for (let i = start; i <= end; i++) {
          const item = fileItems[i];
          if (item) selectedFiles.add(item.dataset.id);
        }
        selectionMode = true;
        updateSelectionUI();
      } else if (!e.shiftKey && !e.ctrlKey && !e.metaKey) {
        if (selectedFiles.size > 0) {
          clearSelection();
          selectionMode = false;
        }
        lastClickedIndex = index;
      }
    });

    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showFileContextMenu(e.clientX, e.clientY, row.dataset);
    });

    row.querySelector('.file-more-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      const rect = e.currentTarget.getBoundingClientRect();
      showFileContextMenu(rect.left, rect.bottom, row.dataset);
    });

    row.querySelector('.row-check')?.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleSelection(row.dataset.id);
      selectionMode = selectedFiles.size > 0;
      lastClickedIndex = index;
    });
  });

  container.querySelector('#select-all-check')?.addEventListener('click', (e) => {
    e.stopPropagation();
    selectAll();
    selectionMode = selectedFiles.size > 0;
  });

  container.querySelectorAll('th[data-sort]').forEach(th => {
    th.addEventListener('click', () => {
      const key = th.dataset.sort;
      if (sortKey === key) {
        sortDir = sortDir === 'asc' ? 'desc' : 'asc';
      } else {
        sortKey = key;
        sortDir = key === 'modified' ? 'desc' : 'asc';
      }
      localStorage.setItem('udrive-sort-key', sortKey);
      localStorage.setItem('udrive-sort-dir', sortDir);
      const main = container.closest('main');
      renderFileList(main, getQueryParams().get('folderId') || 'root');
    });
  });
}

function showFileContextMenu(x, y, dataset) {
  const isFolder = dataset.mime === 'application/vnd.google-apps.folder';
  const items = [];

  if (isFolder) {
    items.push({ icon: 'folder_open', label: 'Open', action: 'open', handler: () => {
      navigateToFolder(dataset.id, dataset.name);
    }});
  } else {
    if (isPreviewable(dataset.mime, dataset.name) && hasPermission('drive:preview')) {
      items.push({ icon: 'visibility', label: 'Preview', action: 'preview', handler: () => openPreview(dataset.id, dataset.name, dataset.mime) });
    }
    if (hasPermission('drive:download_browser')) {
      items.push({ icon: 'download', label: 'Download (Browser)', action: 'download-browser', handler: () => downloadViaBrowserAction(dataset.id, dataset.name) });
    }
    if (hasPermission('drive:download_background')) {
      items.push({ icon: 'downloading', label: 'Download (Background)', action: 'download-bg', handler: () => downloadBackground(dataset.id, dataset.name) });
    }
  }

  if (hasPermission('drive:view')) { // Share link
    items.push({ icon: 'link', label: 'Share link', action: 'share', handler: () => showShareLinkModal(dataset.id, dataset.name, dataset.mime) });
  }

  items.push({ icon: 'info', label: 'Info', action: 'info', handler: () => showFileInfo(dataset.id) });

  if (hasPermission('drive:copy')) {
    items.push({ icon: 'content_copy', label: 'Copy', action: 'copy', handler: () => {
      if (!selectedFiles.has(dataset.id)) {
        selectedFiles.clear();
        selectedFiles.add(dataset.id);
        updateSelectionUI();
      }
      setClipboard('copy');
    }});
  }

  if (hasPermission('drive:move')) {
    items.push({ icon: 'content_cut', label: 'Cut', action: 'cut', handler: () => {
      if (!selectedFiles.has(dataset.id)) {
        selectedFiles.clear();
        selectedFiles.add(dataset.id);
        updateSelectionUI();
      }
      setClipboard('cut');
    }});
  }

  if (hasPermission('drive:rename')) {
    items.push({ icon: 'drive_file_rename_outline', label: 'Rename', action: 'rename', handler: () => renameAction(dataset.id, dataset.name) });
  }

  if (hasPermission('drive:transfer_owner') && !isFolder) {
    items.push({ icon: 'swap_horiz', label: 'Transfer Owner', action: 'transfer', handler: () => showTransferModal(dataset.id, dataset.name) });
  }

  if (hasPermission('drive:delete')) {
    items.push({ divider: true });
    items.push({ icon: 'delete', label: 'Delete', action: 'delete', handler: () => deleteAction(dataset.id, dataset.name) });
  }

  showContextMenu(x, y, items);
}

async function createFolderAction(parentId) {
  const name = prompt('Folder name:');
  if (!name) return;

  try {
    await api('/api/files/folder', { method: 'POST', body: JSON.stringify({ name, parentId }) });
    showToast('Folder created', 'success');
    loadFiles(parentId);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// Create an empty text file, then open it straight in edit mode.
async function createTextFileAction(parentId) {
  const input = prompt('File name:', 'untitled.txt');
  if (!input || !input.trim()) return;
  const name = /\.[a-z0-9]{1,10}$/i.test(input.trim()) ? input.trim() : `${input.trim()}.txt`;

  try {
    const created = await uploadFile(new File([''], name, { type: 'text/plain' }), parentId);
    showToast('File created', 'success');
    await loadFiles(parentId);
    openPreview(created.id, created.name || name, created.mimeType || 'text/plain', true);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// Right-click on empty space: actions that apply to the current folder.
function showEmptyAreaContextMenu(x, y, folderId) {
  const items = [];

  if (hasPermission('drive:create_folder')) {
    items.push({ icon: 'create_new_folder', label: 'New Folder', action: 'new-folder', handler: () => createFolderAction(folderId) });
  }
  if (hasPermission('drive:upload')) {
    items.push({ icon: 'upload', label: 'Upload Files', action: 'upload', handler: () => document.getElementById('file-input')?.click() });
    items.push({ icon: 'note_add', label: 'New Text File', action: 'new-text-file', handler: () => createTextFileAction(folderId) });
  }
  if (clipboard.files.length > 0) {
    items.push({ icon: 'content_paste', label: 'Paste', action: 'paste', handler: () => pasteFiles() });
  }

  if (items.length) items.push({ divider: true });
  if (currentFiles.length > 0) {
    items.push({ icon: 'select_all', label: 'Select All', action: 'select-all', handler: () => selectAll() });
  }
  items.push({ icon: 'refresh', label: 'Refresh', action: 'refresh', handler: () => loadFiles(folderId) });

  showContextMenu(x, y, items);
}

async function showTransferModal(fileId, fileName, fileSize = 0, bulkFiles = null) {
  const existing = document.getElementById('transfer-owner-modal');
  if (existing) existing.remove();

  let accounts;
  try {
    accounts = await api('/api/accounts');
  } catch (err) {
    showToast(err.message, 'error');
    return;
  }

  // Get file info for size and current owner
  let currentOwner = '—';
  let totalSize = fileSize;

  if (bulkFiles) {
    totalSize = bulkFiles.reduce((sum, f) => sum + (parseInt(f.size) || 0), 0);
  } else if (!fileSize) {
    try {
      const info = await api(`/api/files/${fileId}/info`);
      totalSize = parseInt(info.size) || 0;
      currentOwner = info.uploaderName || info.uploaderEmail || '—';
    } catch {}
  }

  const fileLabel = bulkFiles ? `${bulkFiles.length} files` : escapeHtml(fileName);

  const modal = document.createElement('div');
  modal.id = 'transfer-owner-modal';
  modal.className = 'fixed inset-0 z-50 flex items-center justify-center bg-black/50';
  modal.innerHTML = `
    <div class="bg-white dark:bg-gray-800 rounded-xl shadow-2xl w-full max-w-sm mx-4 flex flex-col max-h-[80vh]">
      <div class="p-4 border-b border-gray-200 dark:border-gray-700">
        <h3 class="text-sm font-semibold">Transfer Ownership</h3>
        <p class="text-xs text-gray-500 dark:text-gray-400 mt-1 truncate">${fileLabel}</p>
        <div class="flex items-center gap-3 mt-2 text-xs text-gray-500 dark:text-gray-400">
          <span>Size: <strong>${formatFileSize(totalSize)}</strong></span>
          ${!bulkFiles ? `<span>Owner: <strong>${escapeHtml(currentOwner)}</strong></span>` : ''}
        </div>
      </div>
      <div class="p-4 overflow-auto space-y-2">
        <p class="text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">Select target account:</p>
        ${accounts.map(acc => {
          const freeSpace = acc.storage_limit - acc.storage_used;
          const hasSpace = freeSpace >= totalSize;
          return `
          <label class="flex items-center gap-3 p-2 rounded-lg border ${hasSpace ? 'border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800 cursor-pointer' : 'border-red-200 dark:border-red-900 bg-red-50/50 dark:bg-red-900/10 opacity-60 cursor-not-allowed'}">
            <input type="radio" name="transfer-target" value="${acc.id}" class="text-blue-600" ${!hasSpace ? 'disabled' : ''}>
            <div class="flex-1 min-w-0">
              <p class="text-sm font-medium truncate">${escapeHtml(acc.display_name || acc.email)}</p>
              <p class="text-[10px] text-gray-500 dark:text-gray-400">${(acc.storage_used / (1024**3)).toFixed(1)} / ${(acc.storage_limit / (1024**3)).toFixed(0)} GB · Free: ${formatFileSize(freeSpace)}</p>
            </div>
            ${acc.is_primary ? '<span class="text-[10px] px-1.5 py-0.5 bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300 rounded-full shrink-0">Primary</span>' : ''}
            ${!hasSpace ? '<span class="text-[10px] px-1.5 py-0.5 bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-300 rounded-full shrink-0">Full</span>' : ''}
          </label>
        `;}).join('')}
      </div>
      <div class="p-4 border-t border-gray-200 dark:border-gray-700 flex justify-end gap-2">
        <button id="transfer-cancel" class="btn-secondary text-sm">Cancel</button>
        <button id="transfer-confirm" class="btn-primary text-sm">Transfer</button>
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  modal.addEventListener('click', (e) => { if (e.target === modal) modal.remove(); });
  modal.querySelector('#transfer-cancel').addEventListener('click', () => modal.remove());

  modal.querySelector('#transfer-confirm').addEventListener('click', async () => {
    const selected = modal.querySelector('input[name="transfer-target"]:checked');
    if (!selected) { showToast('Select a target account', 'error'); return; }

    const targetId = parseInt(selected.value);

    if (bulkFiles) {
      for (const f of bulkFiles) {
        addTransferOwnership(f.id, f.name, targetId);
      }
      showToast(`${bulkFiles.length} transfer(s) started in background`, 'info');
    } else {
      addTransferOwnership(fileId, fileName, targetId);
      showToast('Transfer started in background', 'info');
    }
    modal.remove();
  });
}

async function downloadViaBrowserAction(fileId, name) {
  try {
    await downloadViaBrowser(fileId, name);
    showToast('Download started in browser', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function renameAction(fileId, currentName) {
  const newName = prompt('Enter new name:', currentName);
  if (!newName || newName === currentName) return;

  try {
    await api(`/api/files/${fileId}`, { method: 'PATCH', body: JSON.stringify({ name: newName }) });
    showToast('Renamed successfully', 'success');
    const params = getQueryParams();
    loadFiles(params.get('folderId'));
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function deleteAction(fileId, name) {
  if (!confirm(`Delete "${name}"?`)) return;

  try {
    const result = await api(`/api/files/${fileId}`, { method: 'DELETE' });

    if (result.queued) {
      showToast('Delete queued — track it in Progress', 'info');
      currentFiles = currentFiles.filter(f => f.id !== fileId);
      const params = getQueryParams();
      renderFileList(document.getElementById('main-content'), params.get('folderId'));
      return;
    }

    if (result.success === false) {
      showToast(`Partial delete: ${result.deletedFiles || 0} files, ${result.deletedFolders || 0} folders deleted, ${result.failed || 0} failed`, 'error');
    } else {
      showToast('Deleted successfully', 'success');
    }

    const params = getQueryParams();
    loadFiles(params.get('folderId'));
    renderSidebar();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function bulkDelete() {
  const count = selectedFiles.size;
  if (!confirm(`Delete ${count} item(s)?`)) return;

  try {
    const fileIds = [...selectedFiles];
    const result = await api('/api/files/bulk-delete', {
      method: 'POST',
      body: JSON.stringify({ fileIds })
    });

    if (result.queued) {
      showToast(`${count} item(s) queued for deletion — track it in Progress`, 'info');
      currentFiles = currentFiles.filter(f => !selectedFiles.has(f.id));
      selectedFiles.clear();
      const params = getQueryParams();
      renderFileList(document.getElementById('main-content'), params.get('folderId'));
      return;
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function bulkDownload() {
  for (const fileId of selectedFiles) {
    const file = currentFiles.find(f => f.id === fileId);
    if (file && file.mimeType !== 'application/vnd.google-apps.folder') {
      downloadBackground(fileId, file.name);
    }
  }
}

async function showFileInfo(fileId) {
  const panel = document.getElementById('file-info-panel');
  panel.classList.remove('hidden');
  panel.innerHTML = `
    <div class="flex items-center justify-between p-4 border-b border-gray-200 dark:border-gray-700">
      <h3 class="font-semibold text-sm">File Info</h3>
      <button id="close-info-panel" class="btn-icon hover:bg-gray-100 dark:hover:bg-gray-800">
        <span class="material-icons-outlined text-lg">close</span>
      </button>
    </div>
    <div class="p-4 flex items-center justify-center h-32">
      <div class="animate-spin rounded-full h-6 w-6 border-b-2 border-blue-600"></div>
    </div>
  `;

  panel.querySelector('#close-info-panel').addEventListener('click', () => {
    panel.classList.add('hidden');
  });

  try {
    const info = await api(`/api/files/${fileId}/info`);

    const detailsHtml = `
      <div class="flex items-center justify-between p-4 border-b border-gray-200 dark:border-gray-700">
        <h3 class="font-semibold text-sm">File Info</h3>
        <button id="close-info-panel" class="btn-icon hover:bg-gray-100 dark:hover:bg-gray-800">
          <span class="material-icons-outlined text-lg">close</span>
        </button>
      </div>
      <div class="p-4 space-y-4">
        <div class="flex flex-col items-center pb-4 border-b border-gray-200 dark:border-gray-700">
          <span class="material-icons-outlined text-5xl ${getFileIconColor(info.mimeType)} mb-2">${getFileIcon(info.mimeType)}</span>
          <p class="text-sm font-medium text-center break-all">${escapeHtml(info.name)}</p>
        </div>
        <div class="space-y-3 text-sm">
          <div>
            <p class="text-xs text-gray-500 dark:text-gray-400 uppercase font-medium">File ID</p>
            <p class="mt-0.5 font-mono text-xs break-all select-all">${info.id}</p>
          </div>
          <div>
            <p class="text-xs text-gray-500 dark:text-gray-400 uppercase font-medium">Type</p>
            <p class="mt-0.5">${info.mimeType || '—'}</p>
          </div>
          <div>
            <p class="text-xs text-gray-500 dark:text-gray-400 uppercase font-medium">Size</p>
            <p class="mt-0.5">${formatFileSize(info.size)}</p>
          </div>
          <div>
            <p class="text-xs text-gray-500 dark:text-gray-400 uppercase font-medium">Created</p>
            <p class="mt-0.5">${formatDateTime(info.createdTime)}</p>
          </div>
          <div>
            <p class="text-xs text-gray-500 dark:text-gray-400 uppercase font-medium">Modified</p>
            <p class="mt-0.5">${formatDateTime(info.modifiedTime)}</p>
          </div>
          <div>
            <p class="text-xs text-gray-500 dark:text-gray-400 uppercase font-medium">Uploader</p>
            <div class="mt-1 flex items-center gap-2">
              <span class="material-icons-outlined text-lg text-blue-500">account_circle</span>
              <div>
                <p class="font-medium">${escapeHtml(info.uploaderName || info.uploaderEmail || 'Unknown')}</p>
                ${info.uploaderEmail ? `<p class="text-xs text-gray-500 dark:text-gray-400">${escapeHtml(info.uploaderEmail)}</p>` : ''}
              </div>
            </div>
          </div>
        </div>
      </div>
    `;

    panel.innerHTML = detailsHtml;
    panel.querySelector('#close-info-panel').addEventListener('click', () => {
      panel.classList.add('hidden');
    });
  } catch (err) {
    panel.innerHTML = `
      <div class="flex items-center justify-between p-4 border-b border-gray-200 dark:border-gray-700">
        <h3 class="font-semibold text-sm">File Info</h3>
        <button id="close-info-panel" class="btn-icon hover:bg-gray-100 dark:hover:bg-gray-800">
          <span class="material-icons-outlined text-lg">close</span>
        </button>
      </div>
      <div class="p-4 text-sm text-red-500">${err.message}</div>
    `;
    panel.querySelector('#close-info-panel').addEventListener('click', () => {
      panel.classList.add('hidden');
    });
  }
}

export function renderFilesPage() {
  const main = document.getElementById('main-content');
  const params = getQueryParams();
  const hashFolderId = params.get('folderId');
  // Akar Root Drive tak punya folderId di URL: pakai alias 'root' sebagai parent.
  const folderId = hashFolderId || (rootDriveMode() ? 'root' : null);
  const pageTitle = rootDriveMode() ? 'Root Drive' : 'My Drive';
  setDriveScope(rootDriveMode() ? rootDriveAccountId() : null);

  if (!hashFolderId) {
    folderStack = [];
    saveFolderStack();
  } else {
    // Restore stack from sessionStorage if empty (e.g. page refresh)
    if (folderStack.length === 0) {
      folderStack = loadFolderStack();
    }
    // Trim stack if navigating back via breadcrumb
    const idx = folderStack.findIndex(f => f.id === hashFolderId);
    if (idx !== -1) {
      folderStack = folderStack.slice(0, idx + 1);
      saveFolderStack();
    }
  }

  main.innerHTML = `
    <div class="flex h-full">
      <div class="flex-1 min-w-0 flex flex-col min-h-0">
        <div class="sticky top-0 z-10 bg-white dark:bg-gray-900 px-3 md:px-6 pt-3 md:pt-4 pb-2">
          <div class="flex items-center gap-2 md:gap-4">
            <div class="min-w-0 flex-1 overflow-hidden">
              ${renderBreadcrumb(folderStack, { label: pageTitle, href: hashFor(null) })}
            </div>
            ${rootDriveMode() ? `
            <div id="acct-dropdown" class="relative shrink-0">
              <button id="acct-btn" title="Akun Drive"
                class="max-w-44 sm:max-w-64 flex items-center gap-2 py-2 pl-3 pr-2 text-sm rounded-full bg-gray-100 dark:bg-gray-800 border border-transparent hover:bg-gray-200 dark:hover:bg-gray-700">
                <span id="acct-btn-name" class="truncate max-w-20 sm:max-w-32 text-left"></span>
                <span id="acct-btn-usage" class="shrink-0 text-[11px] text-gray-500 dark:text-gray-400 tabular-nums"></span>
                <span class="material-icons-outlined text-base text-gray-500">expand_more</span>
              </button>
              <div id="acct-menu" class="hidden absolute right-0 mt-1 z-20 w-72 max-w-[85vw] max-h-80 overflow-y-auto rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 shadow-lg"></div>
            </div>` : `
            <div class="relative shrink-0">
              <span class="material-icons-outlined absolute left-3 top-1/2 -translate-y-1/2 text-lg text-gray-400 pointer-events-none">search</span>
              <input id="file-search" type="search" placeholder="Search in My Drive"
                class="w-40 sm:w-56 lg:w-72 pl-10 pr-4 py-2 text-sm rounded-full bg-gray-100 dark:bg-gray-800 border border-transparent focus:outline-none focus:bg-white dark:focus:bg-gray-900 focus:border-blue-500">
            </div>`}
            <div class="flex items-center border border-gray-300 dark:border-gray-600 rounded-full overflow-hidden shrink-0">
              <button id="btn-view-list" class="btn-chip ${viewMode === 'list' ? 'bg-blue-50 dark:bg-blue-900/30 border-blue-500 text-blue-600 dark:text-blue-400' : 'hover:bg-gray-50 dark:hover:bg-gray-800'}" title="List view">
                <span class="material-icons-outlined text-base md:text-lg">view_list</span>
              </button>
              <button id="btn-view-grid" class="btn-chip ${viewMode === 'grid' ? 'bg-blue-50 dark:bg-blue-900/30 border-blue-500 text-blue-600 dark:text-blue-400' : 'hover:bg-gray-50 dark:hover:bg-gray-800'}" title="Grid view">
                <span class="material-icons-outlined text-base md:text-lg">grid_view</span>
              </button>
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-1.5 md:gap-2 mt-3">
            ${(hasPermission('drive:create_folder') || hasPermission('drive:upload')) ? `<div class="relative">
              <button id="btn-new" class="btn-primary">
                <span class="material-icons-outlined text-base md:text-lg">add</span>
                <span class="hidden sm:inline">New</span>
                <span class="material-icons-outlined text-base leading-none hidden sm:inline">expand_more</span>
              </button>
              <div id="new-menu" class="hidden absolute left-0 top-full mt-1 z-30 min-w-48 py-1 rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-lg">
                ${hasPermission('drive:create_folder') ? `<button id="btn-new-folder" class="context-menu-item w-full text-left">
                  <span class="material-icons-outlined text-lg text-gray-500">create_new_folder</span>New folder
                </button>` : ''}
                ${hasPermission('drive:upload') ? `<button id="btn-upload" class="context-menu-item w-full text-left">
                  <span class="material-icons-outlined text-lg text-gray-500">upload</span>File upload
                </button>` : ''}
              </div>
            </div>` : ''}
            ${hasPermission('drive:upload') ? `<input type="file" id="file-input" class="hidden" multiple>` : ''}
            ${clipboard.files.length > 0 ? `<button id="btn-paste" class="btn-secondary">
              <span class="material-icons-outlined text-base md:text-lg">content_paste</span>
              <span class="hidden sm:inline">Paste</span>
            </button>` : '<span id="btn-paste" class="hidden"></span>'}
            <span id="file-count" class="ml-auto text-xs text-gray-500 dark:text-gray-400"></span>
          </div>
        </div>


        <div id="bulk-actions" class="hidden fixed bottom-20 md:bottom-6 left-1/2 -translate-x-1/2 z-40 flex items-center gap-1 px-3 py-1.5 bg-blue-50 dark:bg-blue-900/90 border border-blue-200 dark:border-blue-800 rounded-full shadow-lg backdrop-blur">
          <span class="selected-count text-xs font-medium text-blue-700 dark:text-blue-300 mr-2">0 selected</span>
          ${hasPermission('drive:copy') ? `<button id="bulk-copy" class="btn-icon hover:bg-blue-100 dark:hover:bg-blue-800 text-blue-700 dark:text-blue-300" title="Copy">
            <span class="material-icons-outlined">content_copy</span>
          </button>` : ''}
          ${hasPermission('drive:move') ? `<button id="bulk-cut" class="btn-icon hover:bg-blue-100 dark:hover:bg-blue-800 text-blue-700 dark:text-blue-300" title="Cut">
            <span class="material-icons-outlined">content_cut</span>
          </button>` : ''}
          ${(hasPermission('drive:download_browser') || hasPermission('drive:download_background')) ? `<button id="bulk-download" class="btn-icon hover:bg-blue-100 dark:hover:bg-blue-800 text-blue-700 dark:text-blue-300" title="Download">
            <span class="material-icons-outlined">download</span>
          </button>` : ''}
          ${hasPermission('drive:delete') ? `<button id="bulk-delete" class="btn-icon hover:bg-red-100 dark:hover:bg-red-900/30 text-red-600" title="Delete">
            <span class="material-icons-outlined">delete</span>
          </button>` : ''}
          ${hasPermission('drive:transfer_owner') ? `<button id="bulk-transfer" class="btn-icon hover:bg-purple-100 dark:hover:bg-purple-900/30 text-purple-600" title="Transfer Owner">
            <span class="material-icons-outlined">swap_horiz</span>
          </button>` : ''}
          <button id="bulk-clear" class="btn-icon hover:bg-gray-200 dark:hover:bg-gray-700" title="Clear">
            <span class="material-icons-outlined">close</span>
          </button>
        </div>

        <div class="file-list-container flex-1 overflow-auto p-3 md:p-6 pt-0 md:pt-0 pb-20">
          <div class="flex items-center justify-center h-full">
            <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
          </div>
        </div>
      </div>
      <aside id="file-info-panel" class="hidden w-full md:w-72 border-l-0 md:border-l border-gray-200 dark:border-gray-700 overflow-auto shrink-0"></aside>
    </div>
  `;

  if (rootDriveMode()) {
    // Selector akun: memilih akun yang isinya dikelola (tanpa Shared Folder).
    api('/api/accounts').then(accounts => {
      const btn = main.querySelector('#acct-btn');
      const menu = main.querySelector('#acct-menu');
      if (!btn || !menu) return;
      const nameOf = (a) => a.display_name || a.email;
      const usageOf = (a) => `${formatStorage(a.storage_used || 0)} / ${formatStorage(a.storage_limit || 0)}`;
      const current = accounts.find(a => String(a.id) === rootDriveAccountId()) || accounts[0];
      if (current) {
        main.querySelector('#acct-btn-name').textContent = nameOf(current);
        main.querySelector('#acct-btn-usage').textContent = usageOf(current);
      }
      menu.innerHTML = accounts.map(a => `
        <button data-id="${a.id}" class="w-full flex items-center gap-3 px-3 py-2 text-sm text-left hover:bg-gray-50 dark:hover:bg-gray-800 ${String(a.id) === rootDriveAccountId() ? 'bg-blue-50 dark:bg-blue-900/30' : ''}">
          <span class="truncate">${escapeHtml(nameOf(a))}</span>
          <span class="ml-auto shrink-0 text-[11px] text-gray-500 dark:text-gray-400 tabular-nums">${usageOf(a)}</span>
          ${String(a.id) === rootDriveAccountId() ? '<span class="material-icons-outlined text-base text-blue-600 dark:text-blue-400">check</span>' : ''}
        </button>`).join('');
      btn.onclick = (e) => {
        e.stopPropagation();
        menu.classList.toggle('hidden');
      };
      menu.onclick = (e) => {
        const item = e.target.closest('button[data-id]');
        if (!item) return;
        menu.classList.add('hidden');
        localStorage.setItem(ROOT_ACCOUNT_KEY, item.dataset.id);
        window.location.hash = `#/root-drive?accountId=${item.dataset.id}`;
      };
      document.addEventListener('click', () => menu.classList.add('hidden'));
      const remembered = localStorage.getItem(ROOT_ACCOUNT_KEY);
      const active = rootDriveAccountId();
      if (active) {
        localStorage.setItem(ROOT_ACCOUNT_KEY, active);
      } else if (accounts.length) {
        // Tanpa akun di URL: buka akun yang terakhir dikelola, cadangan akun pertama.
        const pick = accounts.some(a => String(a.id) === remembered) ? remembered : accounts[0].id;
        window.location.hash = `#/root-drive?accountId=${pick}`;
      }
    }).catch(err => {
      const container = main.querySelector('.file-list-container');
      if (container) container.innerHTML = `<p class="text-red-500 text-sm p-4">${escapeHtml(err.message)}</p>`;
    });
  }

  main.querySelector('#btn-view-list').addEventListener('click', () => {
    viewMode = 'list';
    localStorage.setItem('udrive-view-mode', 'list');
    renderFilesPage();
  });

  main.querySelector('#btn-view-grid').addEventListener('click', () => {
    viewMode = 'grid';
    localStorage.setItem('udrive-view-mode', 'grid');
    renderFilesPage();
  });

  const searchInput = main.querySelector('#file-search');
  let searchTimer = null;
  searchInput?.addEventListener('input', () => {
    clearTimeout(searchTimer);
    const q = searchInput.value.trim();
    searchTimer = setTimeout(() => runSearch(q), 350);
  });

  async function runSearch(q) {
    const container = main.querySelector('.file-list-container');
    if (q.length < 2) {
      searchActive = false;
      currentFiles = folderFiles;
      renderFileList(main, folderId);
      return;
    }

    searchActive = true;
    container.innerHTML = `
      <div class="flex items-center justify-center h-40">
        <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
      </div>
    `;

    try {
      const { matches } = await api(`/api/files/search?q=${encodeURIComponent(q)}`);
      if (searchInput.value.trim() !== q) return;
      matches.forEach(m => { if (m.trail) searchFolderTrail.set(m.id, m.trail); });
      currentFiles = matches;
      renderFileList(main, folderId);
    } catch (err) {
      container.innerHTML = `<p class="text-red-500 text-sm">${escapeHtml(err.message)}</p>`;
    }
  }

  main.querySelector('#btn-upload')?.addEventListener('click', () => {
    main.querySelector('#file-input').click();
  });

  const newMenu = main.querySelector('#new-menu');
  const menuAbort = new AbortController();
  if (newMenu) {
    main.querySelector('#btn-new')?.addEventListener('click', (e) => {
      e.stopPropagation();
      newMenu.classList.toggle('hidden');
    });
    newMenu.addEventListener('click', () => newMenu.classList.add('hidden'));
    document.addEventListener('click', () => newMenu.classList.add('hidden'), { signal: menuAbort.signal });
  }

  main.querySelector('#file-input')?.addEventListener('change', async (e) => {
    const files = e.target.files;
    if (!files.length) return;

    onUploadComplete(() => {
      loadFiles(folderId);
      renderSidebar();
    });

    for (const file of files) {
      addToUploadQueue(file, folderId);
    }
    e.target.value = '';
  });

  main.querySelector('#btn-new-folder')?.addEventListener('click', () => createFolderAction(folderId));

  main.querySelector('#bulk-delete')?.addEventListener('click', bulkDelete);
  main.querySelector('#bulk-download')?.addEventListener('click', bulkDownload);
  main.querySelector('#bulk-copy')?.addEventListener('click', () => setClipboard('copy'));
  main.querySelector('#bulk-cut')?.addEventListener('click', () => setClipboard('cut'));
  main.querySelector('#bulk-transfer')?.addEventListener('click', () => {
    const bulkFiles = [...selectedFiles].map(id => {
      const file = currentFiles.find(f => f.id === id);
      return file ? { id, name: file.name, size: parseInt(file.size) || 0 } : null;
    }).filter(f => f && f.id);
    if (bulkFiles.length === 0) return;
    showTransferModal(null, null, 0, bulkFiles);
  });
  main.querySelector('#bulk-clear').addEventListener('click', clearSelection);
  main.querySelector('#btn-paste').addEventListener('click', pasteFiles);

  // Keyboard shortcuts
  function keyHandler(e) {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;

    if ((e.ctrlKey || e.metaKey) && e.key === 'c' && selectedFiles.size > 0) {
      e.preventDefault();
      setClipboard('copy');
    } else if ((e.ctrlKey || e.metaKey) && e.key === 'x' && selectedFiles.size > 0) {
      e.preventDefault();
      setClipboard('cut');
    } else if ((e.ctrlKey || e.metaKey) && e.key === 'v' && clipboard.files.length > 0) {
      e.preventDefault();
      pasteFiles();
    } else if ((e.ctrlKey || e.metaKey) && e.key === 'a') {
      e.preventDefault();
      selectAll();
    } else if (e.key === 'Backspace' && !e.ctrlKey && !e.metaKey && !document.getElementById('preview-modal')) {
      e.preventDefault();
      goUpFolder();
    } else if (e.key === 'Delete' && selectedFiles.size > 0 && !e.ctrlKey && !e.metaKey && !document.getElementById('preview-modal')) {
      if (!hasPermission('drive:delete')) return;
      e.preventDefault();
      bulkDelete();
    }
  }
  document.addEventListener('keydown', keyHandler);

  // Drag and drop
  const dropZone = main.querySelector('.file-list-container');
  dropZone.addEventListener('contextmenu', (e) => {
    // Row right-clicks already open the file menu; only handle empty space.
    if (e.target.closest('.file-item')) return;
    e.preventDefault();
    showEmptyAreaContextMenu(e.clientX, e.clientY, folderId);
  });
  // In list view the sticky table header sits inside the drop zone; dragging there is not a file target.
  const overTableHead = (e) => !!e.target.closest('thead');
  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (draggingIds || overTableHead(e)) {
      dropZone.classList.remove('ring-2', 'ring-blue-400', 'ring-inset');
      return;
    }
    dropZone.classList.add('ring-2', 'ring-blue-400', 'ring-inset');
  });
  dropZone.addEventListener('dragleave', () => {
    dropZone.classList.remove('ring-2', 'ring-blue-400', 'ring-inset');
  });
  dropZone.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropZone.classList.remove('ring-2', 'ring-blue-400', 'ring-inset');
    if (draggingIds || overTableHead(e)) return;

    // Read synchronously: Chrome clears dataTransfer after the first await.
    const items = [...e.dataTransfer.items].filter(i => i.kind === 'file');
    const fallbackFiles = [...e.dataTransfer.files];

    onUploadComplete(() => {
      loadFiles(folderId);
      renderSidebar();
    });

    try {
      const count = await uploadDroppedEntries(items, fallbackFiles, folderId);
      if (!count) showToast('No files found in dropped item', 'error');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  loadFiles(folderId);

  return () => {
    document.removeEventListener('keydown', keyHandler);
    menuAbort.abort();
  };
}


function escapeAttr(str) {
  return str.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function showShareLinkModal(fileId, name, mimeType) {
  document.getElementById('share-link-modal')?.remove();
  const isFolder = mimeType === 'application/vnd.google-apps.folder';

  const modal = document.createElement('div');
  modal.id = 'share-link-modal';
  modal.className = 'fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4';
  modal.innerHTML = `
    <div class="bg-white dark:bg-gray-800 rounded-xl shadow-2xl w-full max-w-md max-h-[90vh] overflow-y-auto">
      <div class="p-4 border-b border-gray-200 dark:border-gray-700 flex items-center justify-between gap-3">
        <div class="min-w-0">
          <h3 class="text-sm font-semibold">Share link</h3>
          <p class="text-xs text-gray-500 dark:text-gray-400 mt-0.5 truncate">${escapeHtml(name)}</p>
        </div>
        <button id="share-link-close" class="btn-icon text-gray-400 hover:text-gray-600 dark:hover:text-gray-300">
          <span class="material-icons-outlined text-xl">close</span>
        </button>
      </div>
      <div id="share-link-body" class="p-4 space-y-4">
        <div>
          <p class="text-xs font-medium text-gray-600 dark:text-gray-400 mb-2">Permissions</p>
          <label class="flex items-center gap-2 py-1 opacity-60">
            <input type="checkbox" checked disabled class="rounded"> <span class="text-sm">Read (always on)</span>
          </label>
          <label class="flex items-center gap-2 py-1 cursor-pointer">
            <input type="checkbox" id="share-perm-download" class="rounded"> <span class="text-sm">Download</span>
          </label>
          ${isFolder ? `<label class="flex items-center gap-2 py-1 cursor-pointer">
            <input type="checkbox" id="share-perm-upload" class="rounded"> <span class="text-sm">Upload</span>
          </label>` : ''}
          <label class="flex items-center gap-2 py-1 cursor-pointer">
            <input type="checkbox" id="share-perm-write" class="rounded"> <span class="text-sm">Write (edit text files)</span>
          </label>
        </div>
        <div>
          <label class="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">Expires</label>
          <select id="share-expiry" class="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-sm">
            <option value="1">1 hour</option>
            <option value="24" selected>1 day</option>
            <option value="168">7 days</option>
            <option value="720">30 days</option>
            <option value="">Never</option>
          </select>
        </div>
        <div>
          <label class="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">Password (optional)</label>
          <input id="share-password" type="text" placeholder="Leave empty for none" class="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-sm">
        </div>
        <button id="share-create" class="btn-block w-full">Create link</button>
      </div>
    </div>`;
  document.body.appendChild(modal);

  const close = () => modal.remove();
  modal.querySelector('#share-link-close').addEventListener('click', close);
  modal.addEventListener('click', (e) => { if (e.target === modal) close(); });

  modal.querySelector('#share-create').addEventListener('click', async () => {
    const btn = modal.querySelector('#share-create');
    const permissions = ['read'];
    if (modal.querySelector('#share-perm-download')?.checked) permissions.push('download');
    if (modal.querySelector('#share-perm-upload')?.checked) permissions.push('upload');
    if (modal.querySelector('#share-perm-write')?.checked) permissions.push('write');
    const expiresInHours = modal.querySelector('#share-expiry').value || null;
    const password = modal.querySelector('#share-password').value.trim() || null;

    btn.disabled = true;
    btn.textContent = 'Creating...';
    try {
      const result = await api('/api/share-links', {
        method: 'POST',
        body: JSON.stringify({ fileId, permissions, expiresInHours, password })
      });
      const url = `${window.location.origin}${result.url}`;
      modal.querySelector('#share-link-body').innerHTML = `
        <div class="space-y-3">
          <div class="flex items-center gap-2 text-green-600 dark:text-green-400">
            <span class="material-icons-outlined text-lg">check_circle</span>
            <span class="text-sm font-medium">Link created</span>
          </div>
          <input id="share-link-url" readonly value="${escapeAttr(url)}" class="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-gray-50 dark:bg-gray-900 text-xs font-mono">
          <div class="flex gap-2">
            <button id="share-link-copy" class="btn-primary flex-1 text-sm">Copy link</button>
            <button id="share-link-done" class="btn-secondary flex-1 text-sm">Done</button>
          </div>
          ${result.hasPassword ? '<p class="text-xs text-gray-500 dark:text-gray-400">Password set. Share it separately.</p>' : ''}
          <p class="text-xs text-gray-500 dark:text-gray-400">Permissions: ${result.permissions.join(', ')}${result.expiresAt ? ` · expires ${formatDateTime(result.expiresAt)}` : ' · never expires'}</p>
        </div>`;
      modal.querySelector('#share-link-copy').addEventListener('click', async () => {
        const input = modal.querySelector('#share-link-url');
        try {
          await navigator.clipboard.writeText(input.value);
          showToast('Link copied', 'success');
        } catch {
          input.select();
          document.execCommand('copy');
          showToast('Link copied', 'success');
        }
      });
      modal.querySelector('#share-link-done').addEventListener('click', close);
    } catch (err) {
      btn.disabled = false;
      btn.textContent = 'Create link';
      showToast(err.message, 'error');
    }
  });
}
