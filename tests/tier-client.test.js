import { test, expect, beforeEach } from 'bun:test';
import { setCurrentUser, hasPermission, hasPageAccess, isTier2 } from '../client/auth-state.js';

const ALL = [
  'drive:view', 'settings:view', 'settings:edit', 'settings:keepalive', 'settings:database',
  'admin:view_users', 'admin:view_activity', 'admin:view_logs', 'admin:manage_api', 'admin:view_api_docs',
  'share:view'
];

beforeEach(() => setCurrentUser(null));

test('tanpa user tidak ada akses', () => {
  expect(hasPermission('drive:view')).toBe(false);
  expect(hasPageAccess('drive')).toBe(false);
});

test('Master Tier 1 dapat semua izin', () => {
  setCurrentUser({ id: 1, username: 't1', role: 'master', parent_id: null, permissions: ALL });
  expect(isTier2()).toBe(false);
  for (const p of ALL) expect(hasPermission(p)).toBe(true);
  expect(hasPageAccess('admin')).toBe(true);
});

test('Master Tier 2 tidak melihat fitur global (API Key, Log, Keep-Alive, Database)', () => {
  setCurrentUser({ id: 2, username: 't2', role: 'master', parent_id: 1, permissions: ALL });
  expect(isTier2()).toBe(true);
  expect(hasPermission('admin:manage_api')).toBe(false);
  expect(hasPermission('admin:view_activity')).toBe(false);
  expect(hasPermission('admin:view_logs')).toBe(false);
  expect(hasPermission('settings:keepalive')).toBe(false);
  expect(hasPermission('settings:database')).toBe(false);
});

test('Master Tier 2 tetap dapat fitur biasa', () => {
  setCurrentUser({ id: 2, username: 't2', role: 'master', parent_id: 1, permissions: ALL });
  expect(hasPermission('drive:view')).toBe(true);
  expect(hasPermission('admin:view_users')).toBe(true);
  expect(hasPermission('admin:view_api_docs')).toBe(true);
  expect(hasPageAccess('drive')).toBe(true);
  expect(hasPageAccess('settings')).toBe(true);
  expect(hasPageAccess('share')).toBe(true);
});

test('Slave mengikuti permission yang diberikan induknya', () => {
  setCurrentUser({ id: 3, username: 's1', role: 'slave', parent_id: 2, permissions: ['drive:view', 'trash:view'] });
  expect(isTier2()).toBe(false);
  expect(hasPermission('drive:view')).toBe(true);
  expect(hasPermission('trash:view')).toBe(true);
  expect(hasPermission('admin:manage_api')).toBe(false);
  expect(hasPageAccess('drive')).toBe(true);
  expect(hasPageAccess('trash')).toBe(true);
  expect(hasPageAccess('settings')).toBe(false);
  expect(hasPageAccess('admin')).toBe(false);
});
