import { test, expect } from 'bun:test';

// escapeHtml memakai DOM; stub minimal supaya markdown bisa diuji tanpa browser.
globalThis.document = {
  createElement: () => {
    let value = '';
    return {
      set textContent(v) { value = String(v); },
      get innerHTML() {
        return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      }
    };
  }
};

const { renderAiMarkdown } = await import('../client/lib/ai-markdown.js');

test('URL telanjang jadi link baru-tab, link UDrive dibuka di tab yang sama', () => {
  const html = renderAiMarkdown('Drive: https://drive.google.com/file/d/abc/view\nUDrive: #/?folderId=root');
  expect(html).toContain('<a href="https://drive.google.com/file/d/abc/view" target="_blank" rel="noopener"');
  expect(html).toContain('<a href="#/?folderId=root" class="underline break-all">#/?folderId=root</a>');
});

test('markdown [nama](url) memakai labelnya; URL eksternal tetap tab baru', () => {
  const html = renderAiMarkdown('[P3K](#/?folderId=15pad) dan [Drive](https://drive.google.com/file/d/x/view)');
  expect(html).toContain('<a href="#/?folderId=15pad" class="underline break-all">P3K</a>');
  expect(html).toContain('<a href="https://drive.google.com/file/d/x/view" target="_blank" rel="noopener" class="underline break-all">Drive</a>');
  expect(html).not.toContain('<a href="<a');
});

test('teks di-escape, bukan jadi tag', () => {
  const html = renderAiMarkdown('<img src=x onerror=1> **tebal**');
  expect(html).toContain('&lt;img src=x onerror=1&gt;');
  expect(html).toContain('<strong>tebal</strong>');
});
