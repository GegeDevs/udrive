import { initTheme } from '../theme.js';
import { parseDbDate } from '../time-utils.js';
import { escapeHtml, isTextType, isPreviewable, beautyKind, highlightCode, renderCsv, highlightJson, renderMarkdown } from '../lib/beautify.js';

function formatFileSize(bytes) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

export function renderSharePublicPage() {
  initTheme();
  const main = document.getElementById('main-content');
  document.getElementById('sidebar')?.classList.add('!hidden');
  document.getElementById('mobile-nav')?.classList.add('!hidden');
  document.getElementById('topbar-storage-donut')?.classList.add('!hidden');

  const match = window.location.hash.slice(1).match(/^\/link\/([a-f0-9]+)$/);
  if (match) renderLinkPage(main, match[1]);
  else window.location.hash = '/';
}

async function renderLinkPage(main, token) {
  main.innerHTML = `
    <div class="flex items-center justify-center min-h-[calc(100vh-4rem)] p-4">
      <div class="w-full max-w-2xl">
        <div class="text-center mb-8">
          <span class="material-icons-outlined text-blue-600 dark:text-blue-400 text-5xl">link</span>
          <h1 class="text-2xl font-bold mt-4">Share</h1>
        </div>
        <div id="link-content" class="bg-white dark:bg-gray-800 rounded-xl shadow-lg overflow-hidden">
          <div class="p-8 text-center">
            <p class="text-gray-500">Loading...</p>
          </div>
        </div>
      </div>
    </div>`;
  const content = main.querySelector('#link-content');

  let info;
  try {
    const res = await fetch(`/link/${token}`);
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('application/json')) {
      const text = await res.text();
      throw new Error('Invalid response');
    }
    info = await res.json();
    if (!res.ok) throw new Error(info.error || 'Failed to load');
  } catch (err) {
    content.innerHTML = `<div class="p-8 text-center"><p class="text-red-500">${err.message}</p><a href="#/" class="inline-block mt-4 text-blue-600">Go home</a></div>`;
    return;
  }

  let pwValue = null;

  if (info.hasPassword) {
    content.innerHTML = `
      <div class="p-6">
        <h2 class="text-lg font-semibold mb-2">${escapeHtml(info.name)}</h2>
        <p class="text-sm text-gray-500 mb-4">This link is password protected</p>
        <input id="link-pw" type="password" placeholder="Enter password" class="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg">
        <p id="link-pw-err" class="text-xs text-red-500 mt-1 hidden"></p>
        <button id="link-pw-btn" class="btn-block mt-3">Unlock</button>
      </div>`;
    main.querySelector('#link-pw-btn').addEventListener('click', async () => {
      const pw = main.querySelector('#link-pw').value;
      const errEl = main.querySelector('#link-pw-err');
      errEl.classList.add('hidden');
      const res = await fetch(`/link/${token}?pw=${encodeURIComponent(pw)}`);
      const data = await res.json();
      if (!res.ok) { errEl.textContent = data.error; errEl.classList.remove('hidden'); return; }
      pwValue = pw;
      renderLinkLoaded(content, token, data, pwValue);
    });
    return;
  }

  renderLinkLoaded(content, token, info);
}

function renderLinkLoaded(container, token, info, pw = null) {
  const isFolder = info.resourceType === 'folder';
  const perms = info.permissions || [];
  const q = pw ? `?pw=${encodeURIComponent(pw)}` : '';
  container.innerHTML = `
    <div class="p-6 border-b border-gray-200 dark:border-gray-700">
      <div class="flex items-center gap-3">
        <span class="material-icons-outlined text-3xl text-blue-600">${isFolder ? 'folder' : 'description'}</span>
        <div class="flex-1 min-w-0">
          <h2 class="font-semibold truncate">${escapeHtml(info.name)}</h2>
          <p class="text-xs text-gray-500">${info.size ? formatFileSize(info.size) : isFolder ? 'Folder' : ''} · ${perms.join(', ')}${info.expiresAt ? ` · expires ${parseDbDate(info.expiresAt).toLocaleString()}` : ''}</p>
        </div>
      </div>
    </div>
    <div class="p-6 space-y-3">
      ${perms.includes('read') && !isFolder ? `<button id="lnk-preview" class="btn-secondary w-full">Preview</button>` : ''}
      ${perms.includes('download') && !isFolder ? `<button id="lnk-dl" class="btn-primary w-full">Download</button>` : ''}
      ${perms.includes('write') && !isFolder ? `<button id="lnk-edit" class="btn-secondary w-full">Edit (text)</button>` : ''}
      ${isFolder && perms.includes('read') ? `<button id="lnk-browse" class="btn-secondary w-full">Browse</button>` : ''}
      ${isFolder && perms.includes('upload') ? `<button id="lnk-upload" class="btn-secondary w-full">Upload files</button>` : ''}
    </div>
    <div id="lnk-panel" class="p-6 border-t border-gray-200 dark:border-gray-700 hidden"></div>`;

  const panel = container.querySelector('#lnk-panel');

  container.querySelector('#lnk-dl')?.addEventListener('click', () => {
    window.location.href = `/link/${token}/download/${info.fileId}${q}`;
  });
  container.querySelector('#lnk-preview')?.addEventListener('click', () => {
    openLinkPreview(token, pw, info.fileId, info.name, info.mimeType, perms, false);
  });
  container.querySelector('#lnk-edit')?.addEventListener('click', () => {
    openLinkPreview(token, pw, info.fileId, info.name, info.mimeType, perms, true);
  });

  container.querySelector('#lnk-browse')?.addEventListener('click', async () => {
    panel.classList.remove('hidden');
    panel.innerHTML = '<p class="text-sm text-gray-500">Loading...</p>';
    try {
      const res = await fetch(`/link/${token}/children${q}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to load');
      renderLinkChildren(panel, token, pw, data.items, perms);
    } catch (e) {
      panel.innerHTML = `<p class="text-red-500 text-sm">${e.message}</p>`;
    }
  });

  container.querySelector('#lnk-upload')?.addEventListener('click', () => {
    panel.classList.remove('hidden');
    panel.innerHTML = `
      <form id="lnk-up-form" class="space-y-2">
        <input type="file" id="lnk-up-file" class="w-full text-sm">
        <button class="btn-primary w-full" type="submit">Upload</button>
      </form>
      <p id="lnk-up-msg" class="text-xs text-gray-500 mt-2"></p>`;
    panel.querySelector('#lnk-up-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = panel.querySelector('#lnk-up-file').files[0];
      if (!f) return;
      const msg = panel.querySelector('#lnk-up-msg');
      msg.textContent = 'Uploading...';
      try {
        // File besar dipecah supaya tiap request tetap di bawah batas Cloudflare.
        if (f.size >= CHUNK_UPLOAD_MIN) {
          await uploadFileChunked(token, q, f, (pct) => { msg.textContent = `Uploading... ${pct}%`; });
          msg.textContent = 'Uploaded';
          return;
        }
        const fd = new FormData();
        fd.append('file', f);
        const res = await fetch(`/link/${token}/upload${q}`, { method: 'POST', body: fd });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Upload failed');
        msg.textContent = 'Uploaded';
      } catch (err) {
        msg.textContent = err.message;
      }
    });
  });
}

const CHUNK_UPLOAD_MIN = 8 * 1024 * 1024;

async function uploadFileChunked(token, q, file, onProgress) {
  const init = await fetch(`/link/${token}/upload/init${q}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: file.name, type: file.type, size: file.size })
  });
  const meta = await init.json().catch(() => ({}));
  if (!init.ok) throw new Error(meta.error || `Upload failed: ${init.status}`);

  const { uploadId, chunkSize } = meta;
  const sep = q ? '&' : '?';
  let offset = 0;
  while (offset < file.size) {
    const end = Math.min(offset + chunkSize, file.size);
    const res = await fetch(`/link/${token}/upload/chunk${q}${sep}uploadId=${encodeURIComponent(uploadId)}&offset=${offset}`, {
      method: 'PUT',
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      body: file.slice(offset, end)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Upload failed: ${res.status}`);
    if (body.id) { onProgress(100); return body; }
    offset = typeof body.received === 'number' ? body.received : end;
    onProgress(Math.round((offset / file.size) * 100));
  }
  throw new Error('Upload incomplete');
}

function renderLinkChildren(panel, token, pw, items, perms) {
  const q = pw ? `?pw=${encodeURIComponent(pw)}` : '';
  const images = items.filter(f => f.mimeType?.startsWith('image/'));
  panel.innerHTML = `<div class="space-y-1">${items.map(f => {
    const isDir = f.mimeType === 'application/vnd.google-apps.folder';
    return `<a href="#" data-id="${f.id}" data-name="${escapeHtml(f.name)}" data-mime="${f.mimeType}" class="flex items-center gap-2 p-2 rounded hover:bg-gray-100 dark:hover:bg-gray-700 cursor-pointer">
      <span class="material-icons-outlined text-sm text-gray-500">${isDir ? 'folder' : 'description'}</span>
      <span class="flex-1 text-sm truncate">${escapeHtml(f.name)}</span>
      ${!isDir && perms.includes('download') ? '<span class="material-icons-outlined text-sm text-gray-400">download</span>' : ''}
    </a>`;
  }).join('')}</div>`;
  panel.querySelectorAll('a').forEach(a => {
    a.addEventListener('click', async (e) => {
      e.preventDefault();
      const mime = a.dataset.mime;
      const fid = a.dataset.id;
      const isDir = mime === 'application/vnd.google-apps.folder';
      if (isDir) {
        const res = await fetch(`/link/${token}/children?folderId=${fid}${q ? '&' + q.slice(1) : ''}`);
        const d = await res.json();
        if (res.ok) renderLinkChildren(panel, token, pw, d.items, perms);
      } else if (isPreviewable(mime, a.dataset.name)) {
        const idx = images.findIndex(f => f.id === fid);
        openLinkPreview(token, pw, fid, a.dataset.name, mime, perms, false, images.length > 1 ? images : null, idx);
      } else if (perms.includes('download')) {
        window.location.href = `/link/${token}/download/${fid}${q}`;
      }
    });
  });
}

function openLinkPreview(token, pw, fileId, name, mimeType, perms, startInEdit = false, images = null, index = 0) {
  document.getElementById('link-preview-modal')?.remove();
  const q = pw ? `?pw=${encodeURIComponent(pw)}` : '';
  const srcFor = (id) => `/link/${token}/preview/${id}${q}`;
  const isImage = mimeType.startsWith('image/');
  const isVideo = mimeType.startsWith('video/');
  const isPdf = mimeType === 'application/pdf';
  const isText = isTextType(mimeType, name);
  const canEdit = isText && perms.includes('write');
  const beauty = isText ? beautyKind(mimeType, name) : null;
  const imageList = isImage && images && images.length > 1 ? images : null;
  let imageIndex = imageList ? Math.max(0, index) : -1;
  let raw = false;
  let editing = canEdit && startInEdit;
  let content = '';

  let body;
  if (isImage) body = `
    <div class="w-full h-full flex items-center justify-center relative">
      <div id="lp-loading" class="absolute inset-0 flex items-center justify-center bg-black/80 z-10">
        <div class="w-10 h-10 border-4 border-white/30 border-t-white rounded-full animate-spin"></div>
      </div>
      <img id="lp-img" src="${srcFor(fileId)}" alt="${escapeHtml(name)}" class="max-w-full max-h-full object-contain">
    </div>`;
  else if (isVideo) body = `<video src="${srcFor(fileId)}" controls autoplay class="w-full h-full object-contain"></video>`;
  else if (isPdf) body = `<iframe src="${srcFor(fileId)}" title="${escapeHtml(name)}" class="w-full h-full border-0 bg-white"></iframe>`;
  else if (isText) body = `
    <div class="w-full h-full relative bg-white dark:bg-gray-900">
      <textarea id="lp-text" spellcheck="false" placeholder="Loading…" class="w-full h-full resize-none overflow-auto p-4 text-sm font-mono leading-relaxed bg-transparent text-gray-800 dark:text-gray-200 focus:outline-none"></textarea>
      <div id="lp-rendered" class="hidden absolute inset-0 overflow-auto px-6 py-5 md-body"></div>
    </div>`;
  else body = `<div class="w-full h-full flex flex-col items-center justify-center gap-3 text-gray-300"><span class="material-icons-outlined text-5xl">visibility_off</span><p class="text-sm">Preview not available</p>${perms.includes('download') ? `<a href="/link/${token}/download/${fileId}${q}" class="btn-primary">Download</a>` : ''}</div>`;

  const modal = document.createElement('div');
  modal.id = 'link-preview-modal';
  modal.className = 'fixed inset-0 z-50 bg-black/80';
  modal.innerHTML = `
    <div class="absolute inset-0 flex flex-col">
      <div class="flex items-center justify-between gap-2 px-3 py-1.5 bg-black/80 text-white shrink-0">
        <p class="truncate text-xs font-medium"><span id="lp-name">${escapeHtml(name)}</span><span id="lp-dirty" class="hidden text-amber-300 ml-2" title="Unsaved changes">●</span></p>
        <div class="flex items-center gap-1 shrink-0">
          ${imageList ? `<button id="lp-prev" class="btn-icon hover:bg-white/10 text-white" title="Previous image" ${imageIndex <= 0 ? 'disabled' : ''}><span class="material-icons-outlined">chevron_left</span></button>
          <button id="lp-next" class="btn-icon hover:bg-white/10 text-white" title="Next image" ${imageIndex >= imageList.length - 1 ? 'disabled' : ''}><span class="material-icons-outlined">chevron_right</span></button>` : ''}
          ${beauty ? `<button id="lp-format" class="btn-icon hover:bg-white/10 text-white" title="Plain text"><span class="material-icons-outlined">code</span></button>` : ''}
          ${canEdit ? `<button id="lp-toggle" class="btn-icon hover:bg-white/10 text-white" title="Edit mode"><span class="material-icons-outlined">edit</span></button>` : ''}
          ${canEdit ? `<button id="lp-save" class="btn-icon hover:bg-white/10 text-white hidden" title="Save"><span class="material-icons-outlined">save</span></button>` : ''}
          <button id="lp-close" class="btn-icon hover:bg-white/10 text-white" title="Close"><span class="material-icons-outlined">close</span></button>
        </div>
      </div>
      <div class="flex-1 overflow-hidden bg-black/90">${body}</div>
    </div>`;
  document.body.appendChild(modal);

  if (isImage) {
    const img = modal.querySelector('#lp-img');
    const loading = modal.querySelector('#lp-loading');
    const hide = () => loading?.classList.add('hidden');
    img.onload = img.onerror = hide;
    if (img.complete) hide();
  }

  const close = () => { modal.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => {
    if (e.key === 'Escape') return close();
    if (imageList && e.key === 'ArrowLeft') showImage(imageList[imageIndex - 1]?.id);
    if (imageList && e.key === 'ArrowRight') showImage(imageList[imageIndex + 1]?.id);
  };
  document.addEventListener('keydown', onKey);
  modal.querySelector('#lp-close').addEventListener('click', close);
  modal.addEventListener('click', (e) => { if (e.target === modal) close(); });

  const showImage = (newId) => {
    if (!imageList) return;
    const idx = imageList.findIndex(f => f.id === newId);
    if (idx < 0) return;
    imageIndex = idx;
    const item = imageList[idx];
    const img = modal.querySelector('#lp-img');
    const loading = modal.querySelector('#lp-loading');
    img.style.opacity = '0.4';
    loading?.classList.remove('hidden');
    img.onload = img.onerror = () => { img.style.opacity = '1'; loading?.classList.add('hidden'); };
    img.src = `${srcFor(newId)}${q ? '&' : '?'}t=${Date.now()}`;
    img.alt = escapeHtml(item.name);
    modal.querySelector('#lp-name').textContent = item.name;
    const prev = modal.querySelector('#lp-prev');
    const next = modal.querySelector('#lp-next');
    if (prev) prev.disabled = imageIndex <= 0;
    if (next) next.disabled = imageIndex >= imageList.length - 1;
  };
  modal.querySelector('#lp-prev')?.addEventListener('click', () => showImage(imageList[imageIndex - 1]?.id));
  modal.querySelector('#lp-next')?.addEventListener('click', () => showImage(imageList[imageIndex + 1]?.id));

  if (isText) {
    const ta = modal.querySelector('#lp-text');
    const rendered = modal.querySelector('#lp-rendered');
    const dirty = modal.querySelector('#lp-dirty');
    const saveBtn = modal.querySelector('#lp-save');
    const formatBtn = modal.querySelector('#lp-format');

    const renderBeauty = () => {
      if (beauty === 'markdown') rendered.innerHTML = renderMarkdown(content);
      else if (beauty === 'csv') rendered.innerHTML = renderCsv(content, /\.tsv$/i.test(name) ? '\t' : ',');
      else if (beauty === 'code') rendered.innerHTML = `<pre class="p-4 text-[13px] font-mono leading-relaxed whitespace-pre-wrap break-words">${highlightCode(content)}</pre>`;
      else rendered.innerHTML = `<pre class="p-4 text-sm font-mono whitespace-pre-wrap break-words">${highlightJson(content)}</pre>`;
    };
    const updateView = () => {
      const showRendered = !!beauty && !editing && !raw;
      rendered.classList.toggle('hidden', !showRendered);
      ta.classList.toggle('hidden', showRendered);
      if (showRendered) renderBeauty();
      if (formatBtn) formatBtn.title = raw ? 'Beautify' : 'Plain text';
    };

    fetch(srcFor(fileId))
      .then(async (r) => {
        if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error(d.error || 'Preview failed'); }
        return r.text();
      })
      .then((t) => { content = t; ta.value = t; ta.readOnly = !canEdit; if (editing) ta.focus(); else updateView(); })
      .catch((e) => { ta.value = ''; ta.placeholder = e.message; });

    ta.addEventListener('input', () => {
      content = ta.value;
      dirty?.classList.toggle('hidden', false);
      saveBtn?.classList.toggle('hidden', false);
      if (!editing) updateView();
    });
    formatBtn?.addEventListener('click', () => { raw = !raw; updateView(); });
    modal.querySelector('#lp-toggle')?.addEventListener('click', () => {
      editing = !editing;
      if (!editing) content = ta.value;
      updateView();
      if (editing) ta.focus();
    });
    saveBtn?.addEventListener('click', async () => {
      saveBtn.querySelector('span').textContent = 'progress_activity';
      try {
        const r = await fetch(`/link/${token}/content/${fileId}${q}`, { method: 'PUT', headers: { 'Content-Type': 'text/plain' }, body: ta.value });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || 'Save failed');
        content = ta.value;
        dirty?.classList.add('hidden');
        saveBtn.classList.add('hidden');
        updateView();
      } catch (e) {
        alert(e.message);
      } finally {
        saveBtn.querySelector('span').textContent = 'save';
      }
    });
  }
}
