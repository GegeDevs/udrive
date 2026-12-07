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

test('Master Tier 2 = Tier 1 dari sisi izin (akses semua fitur)', () => {
  setCurrentUser({ id: 2, username: 't2', role: 'master', parent_id: 1, permissions: ALL });
  expect(isTier2()).toBe(true);
  for (const p of ALL) expect(hasPermission(p)).toBe(true);
  expect(hasPageAccess('drive')).toBe(true);
  expect(hasPageAccess('settings')).toBe(true);
  expect(hasPageAccess('admin')).toBe(true);
  expect(hasPageAccess('share')).toBe(true);
});

test('hanya Master Tier 1 dan Tier 2 sebagai tipe akun', () => {
  setCurrentUser({ id: 2, username: 't2', role: 'master', parent_id: 1, permissions: ALL });
  expect(isTier2()).toBe(true);
  setCurrentUser({ id: 1, username: 't1', role: 'master', parent_id: null, permissions: ALL });
  expect(isTier2()).toBe(false);
});
