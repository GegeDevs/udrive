// Cakupan akun untuk halaman Root Drive. Halaman menyetelnya saat render, dan
// setiap panggilan /api/files ditempeli petunjuk ?accountId= supaya operasi
// memakai token akun yang dipilih, bukan akun primary.
let scopeAccountId = null;

export function setDriveScope(accountId) {
  scopeAccountId = accountId ? String(accountId) : null;
}

export function withScope(path) {
  if (!scopeAccountId || !path.startsWith('/api/files')) return path;
  return path + (path.includes('?') ? '&' : '?') + `accountId=${scopeAccountId}`;
}
