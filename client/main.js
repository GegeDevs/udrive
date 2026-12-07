import './style.css';
import { initTheme } from './theme.js';
import { updateLastDeployTime } from './update-timestamp.js';
import { registerRoute, initRouter, navigate } from './router.js';
import { renderSidebar } from './components/sidebar.js';
import { initSidebarToggle } from './components/sidebar-toggle.js';
import { renderFilesPage } from './pages/files.js';
import { renderAccountsPage } from './pages/accounts.js';
import { renderSettingsPage } from './pages/settings.js';
import { renderTrashPage } from './pages/trash.js';
import { renderLoginPage } from './pages/login.js';
import { renderSetupPage } from './pages/setup.js';
import { renderUsersPage } from './pages/users.js';
import { renderActivityPage } from './pages/activity.js';
import { renderLogsPage } from './pages/logs.js';
import { renderTransferPage } from './pages/transfer.js';
import { renderProgressPage } from './pages/progress.js';
import { renderStoragePage } from './pages/storage.js';
import { renderApiAccessPage } from './pages/api-access.js';
import { renderApiDocsPage } from './pages/api-docs.js';
import { renderSharePublicPage } from './pages/share-public.js';
import { renderFileSharePage, destroyFileSharePage } from './pages/file-share.js';
import { showLogoutModal } from './components/logout-modal.js';
import { mountAiChat } from './components/ai-chat.js';
import { api } from './api.js';
import { setCurrentUser, hasPermission, hasPageAccess, canUseFeature, isTier2 } from './auth-state.js';
import { loadTimeSettings } from './time-utils.js';

initTheme();
updateLastDeployTime();

async function initApp() {
  // Public share routes bypass auth
  const hash = window.location.hash.slice(1) || '/';
  const isPublicShare = (h) => h === '/share' || h.startsWith('/share/') || h.startsWith('/link/');
  if (isPublicShare(hash)) {
    renderSharePublicPage();
    window.addEventListener('hashchange', () => {
      const h = window.location.hash.slice(1) || '/';
      if (isPublicShare(h)) {
        renderSharePublicPage();
      } else {
        window.location.reload();
      }
    });
    return;
  }

  try {
    const { initialized } = await api('/api/users/check');

    if (!initialized) {
      renderSetupPage();
      return;
    }

    let user;
    try {
      user = await api('/api/users/me');
    } catch (e) {
      renderLoginPage();
      return;
    }

    setCurrentUser(user);
    await loadTimeSettings();
    // Re-render so the deploy timestamp follows the settings timezone/format
    updateLastDeployTime();

    renderSidebar();
    initSidebarToggle();
    initMobileNav();
    if (hasPermission('drive:view')) mountAiChat();

    document.getElementById('sidebar')?.classList.remove('!hidden');
    document.getElementById('mobile-nav')?.classList.remove('hidden');
    document.getElementById('topbar-storage-donut')?.classList.remove('hidden');

    const logoutBtn = document.getElementById('btn-logout-topbar');
    if (logoutBtn) {
      if (hasPageAccess('settings')) {
        logoutBtn.classList.add('hidden');
      } else {
        logoutBtn.classList.remove('hidden');
      }
      logoutBtn.addEventListener('click', () => showLogoutModal());
    }

    registerRoute('/', () => {
      if (!hasPageAccess('drive')) { navigate('/login'); return; }
      return renderFilesPage();
    });
    registerRoute('/accounts', () => {
      if (!hasPageAccess('accounts')) { navigate('/'); return; }
      renderAccountsPage();
    });
    registerRoute('/settings', () => {
      if (!hasPageAccess('settings')) { navigate('/'); return; }
      renderSettingsPage();
    });
    registerRoute('/trash', () => {
      if (!hasPageAccess('trash')) { navigate('/'); return; }
      renderTrashPage();
    });
    registerRoute('/users', () => {
      if (!hasPermission('admin:view_users') || isTier2()) { navigate('/'); return; }
      renderUsersPage();
    });
    registerRoute('/activity', () => {
      if (!hasPermission('admin:view_activity')) { navigate('/'); return; }
      renderActivityPage();
    });
    registerRoute('/logs', () => {
      if (!hasPermission('admin:view_logs')) { navigate('/'); return; }
      renderLogsPage();
    });
    registerRoute('/transfer', () => {
      renderTransferPage();
    });
    registerRoute('/progress', () => {
      return renderProgressPage();
    });
    registerRoute('/storage', () => {
      if (!hasPageAccess('storage')) { navigate('/'); return; }
      renderStoragePage();
    });
    registerRoute('/root-drive', () => {
      // Selector akun memakai daftar akun, jadi butuh akses halaman Accounts.
      if (!hasPageAccess('drive') || !hasPageAccess('accounts')) { navigate('/'); return; }
      renderFilesPage();
    });
    registerRoute('/api-access', () => {
      if (!hasPermission('admin:manage_api') || !canUseFeature('api-access')) { navigate('/'); return; }
      renderApiAccessPage();
    });
    registerRoute('/api-docs', () => {
      if (!hasPermission('admin:view_api_docs') || !canUseFeature('api-docs')) { navigate('/'); return; }
      renderApiDocsPage();
    });
    registerRoute('/file-share', () => {
      if (!hasPageAccess('share') || !canUseFeature('file-share')) { navigate('/'); return; }
      renderFileSharePage();
      return destroyFileSharePage;
    });
    registerRoute('/login', renderLoginPage);

    initRouter();
  } catch (err) {
    console.error('Init failed:', err);
    renderLoginPage();
  }
}

function initMobileNav() {
  const mobileNav = document.getElementById('mobile-nav');
  if (!mobileNav) return;

  mobileNav.querySelectorAll('.mobile-nav-link').forEach(link => {
    const path = link.dataset.path;
    let visible = true;
    if (path === '/' && !hasPageAccess('drive')) visible = false;
    if (path === '/trash' && !hasPageAccess('trash')) visible = false;
    if (path === '/storage' && !hasPageAccess('storage')) visible = false;
    if (path === '/accounts' && !hasPageAccess('accounts')) visible = false;
    if (path === '/settings' && !hasPageAccess('settings')) visible = false;
    if (path === '/users' && (!hasPermission('admin:view_users') || isTier2())) visible = false;
    if (path === '/activity' && !hasPermission('admin:view_activity')) visible = false;
    if (path === '/logs' && !hasPermission('admin:view_logs')) visible = false;
    if (path === '/api-access' && (!hasPermission('admin:manage_api') || !canUseFeature('api-access'))) visible = false;
    if (path === '/api-docs' && (!hasPermission('admin:view_api_docs') || !canUseFeature('api-docs'))) visible = false;
    if (path === '/file-share' && (!hasPageAccess('share') || !canUseFeature('file-share'))) visible = false;
    link.classList.toggle('hidden', !visible);
  });

  const visibleLinks = mobileNav.querySelectorAll('.mobile-nav-link:not(.hidden)');
  if (visibleLinks.length <= 1) {
    mobileNav.style.display = 'none';
  }

  function updateMobileNav() {
    const hash = window.location.hash.slice(1) || '/';
    const path = hash.split('?')[0];
    document.querySelectorAll('.mobile-nav-link').forEach(link => {
      const linkPath = link.dataset.path;
      if (linkPath === path) {
        link.classList.add('text-blue-600', 'dark:text-blue-400');
        link.classList.remove('text-gray-500', 'dark:text-gray-400');
      } else {
        link.classList.remove('text-blue-600', 'dark:text-blue-400');
        link.classList.add('text-gray-500', 'dark:text-gray-400');
      }
    });
  }
  updateMobileNav();
  window.addEventListener('hashchange', updateMobileNav);
}

// Installable PWA (works on Chrome desktop & Android; "Add to Home Screen"
// on iOS Safari). A secure context (HTTPS or localhost) is required.
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

initApp();
