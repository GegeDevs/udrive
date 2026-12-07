# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

UDrive is a unified Google Drive manager that pools multiple free Google Drive accounts (15GB each) into one seamless storage interface. It uses a shared folder concept where one primary account shares a folder with all other accounts, and uploads are automatically distributed to accounts with available space.

The project now supports Docker and native Bun only. Hosted edge runtimes and external queue services are intentionally not supported.

## Commands

```bash
bun run dev      # Hono server (port 3000) + Vite dev server (port 5173, hot reload)
bun run build    # Build frontend to dist/
bun start        # Production server (Hono on Bun, serves dist/)
```

Development: access via `localhost:5173` (Vite proxies /api/, /auth/, /dlink/, and /link/ to :3000).
Production: access via `localhost:3000`.

## Architecture

**Backend** (`src/`): Hono framework on Bun.

- `src/app.js` — Hono app factory, accepts DB getter and env vars, mounts all routes
- `src/local.js` — Bun entry point for native/Docker, uses @hono/node-server + bun:sqlite, serves `dist/`, runs keep-alive and storage schedulers
- `src/db/index.js` — SQLite DB factory + initDB (creates tables, runs migrations, migrates old permissions)
- `src/db/local.js` — bun:sqlite wrapper with async prepare/bind/first/all/run API
- `src/middleware/auth.js` — Session auth: authenticate, requireAuth, requireMaster, requirePermission, hasPageAccess, createSession, deleteSession. Exports ALL_PERMISSIONS and PERMISSION_GROUPS
- `src/middleware/api-auth.js` — API key auth: authenticateApiKey, checkRateLimit, requireApiPermission, generateApiKey
- `src/services/google-drive.js` — All Drive operations via direct REST fetch (no googleapis package)
- `src/services/token-manager.js` — OAuth2 token refresh via fetch
- `src/services/password.js` — PBKDF2 password hashing (Web Crypto API)
- `src/services/upload-sessions.js` — Sesi Drive resumable bersama jalur My Drive & link share publik (init/potongan/status, TTL 6 jam, di memori proses); `findUploadSession` dipakai `init` untuk melanjutkan sesi yang sama saat unggahan di-resume
- `src/services/account-selector.js` — Picks non-primary account with most available space
- `src/services/keep-alive.js` — Upload+delete temp file per account to maintain activity
- `src/services/logger.js` — logActivity() and logSystem() with enable/disable check from settings
- `src/routes/auth.js` — Google OAuth2 flow + callback, auto-shares folder, assigns card colors
- `src/routes/files.js` — File CRUD with per-action permission checks, trash/restore, thumbnail proxy, video range requests, transfer ownership, download tokens. Unggahan bertahap (resumable): `POST /api/files/upload/init` + `PUT /api/files/upload/chunk?uploadId=&offset=` + `GET /api/files/upload/status?uploadId=` — potongan di-append ke satu sesi Drive resumable, jadi batas body Cloudflare 100 MB tidak berlaku di jalur ini (sesi disimpan di memori proses, hilang saat restart)
- `src/routes/accounts.js` — Account management, card colors, rclone import/export
- `src/routes/share-links.js` — Share link per file/folder: publik (info, children, download, preview, edit teks, unggah) + admin CRUD. Unggah folder punya jalur bertahap (`POST /:token/upload/init`, `PUT /:token/upload/chunk`, `GET /:token/upload/status`) memakai sesi Drive resumable yang terikat token; izin `upload`, sandi (`?pw=`/`x-share-password`) dan `expires_at` dicek di setiap request
- `src/routes/settings.js` — Key-value settings, keep-alive trigger, database export/import
- `src/routes/users.js` — Users: setup, login/logout, `/me`, `GET /` (subpohon), `POST /` (hanya Tier 1; akun baru = Master Tier 2 di bawahnya), `DELETE /:id` (Tier 1 & induk berisi anak/drive ditolak), ganti sandi, ganti username (`PATCH /:id/username`), disable/enable (`PATCH /:id/status` — disable cabut sesi; login user disabled ditolak 403; tidak boleh disable diri sendiri/Tier 1), fitur per akun Tier 2 (`PUT /:id/features`)
- `src/routes/activity.js` — Activity log listing with filters
- `src/routes/logs.js` — System log listing with filters
- `src/routes/api-keys.js` — API key management (CRUD, settings)
- `src/routes/api-v1.js` — Public API endpoints (auth via API key, rate limited)
- `src/routes/s3.js` — S3 subset path-style di `/s3` (bucket tunggal `udrive` = Shared Folder, key = path). Auth: API key dipakai sebagai `access_key_id` (SigV4 tidak diverifikasi, `secret_access_key` bebas karena server hanya simpan hash). Handles: ListBuckets/ListObjectsV2, PUT/GET(Range)/HEAD/DELETE objek, CreateBucket no-op, multipart upload (bagian staging di `data/s3mpu`, disatukan saat Complete; batas Cloudflare 100 MB/request & ~100 s berarti bagian harus <100 MB — Complete meng-append bagian ke satu sesi resumable Drive (tidak lagi menyatukan di memori; tiap bagian dibuang dari staging setelah terkirim)). Upload memakai `selectAccount` + `ensureAccountFolderAccess` seperti WebDAV
- `src/routes/storage.js` — Statistik My Drive: `GET /api/storage/stats` (total kuota/pemakaian/file dari DB + rincian per akun, disaring `scoped(user)`) dan `GET /api/storage/extensions` + `POST /api/storage/extensions/scan` (pindai pohon folder bersama, hitung 10 ekstensi terbanyak; hasil di-cache 10 menit per pemilik). Izin `storage:view`
- `src/routes/ai.js` — AI chat: OpenAI-compatible tool-calling loop over the Drive services (`/api/ai/chat`, `/execute`, `/config`, `/history` + `/history/sessions/:id/messages`), tools gated by the caller's drive permissions; hasil pencarian/daftar disertai link UDrive (`#/?folderId=<id>`) yang dibuka di tab sama. Riwayat = sesi append-only (`ai_chat_sessions` + `ai_messages.session_id/client_id`); percakapan dimiliki client, server hanya menyimpan salinan

**Frontend** (`client/`): Vanilla JS SPA built with Vite + TailwindCSS v4.

- Hash-based routing (`#/`, `#/accounts`, `#/settings`, `#/trash`, `#/storage`, `#/users`, `#/activity`, `#/logs`, `#/transfer`, `#/api-access`, `#/login`, `/link/<token>` (publik))
- `client/main.js` — Auth flow (check setup → login → init app), route guards using hasPageAccess()
- `client/auth-state.js` — Shared auth state: currentUser, hasPermission, hasPageAccess, PERMISSION_GROUPS
- `client/time-utils.js` — Shared time formatting (timezone + 12/24h from settings)
- `client/pages/files.js` — File manager: grid/list, multi-select (Ctrl/Shift/long-press), copy/cut/paste, file info, preview, lazy thumbnails, transfer ownership modal
- `client/pages/accounts.js` — Account cards (colored grid), rclone import/export, color picker
- `client/pages/settings.js` — Shared folder ID, theme, timezone, time format, keep-alive, logging toggles, download speed, database download/upload, logout
- `client/pages/trash.js` — Trashed files from all accounts
- `client/pages/storage.js` — Storage stats: kartu total kuota/terpakai/tersedia/jumlah file, pie chart pemakaian per akun (warna dari kartu akun), dan blok 10 ekstensi terbanyak (tombol Pindai sekarang / Pindai ulang)
- `client/pages/users.js` — Manajemen user (dua tipe saja: Master Tier 1 & Tier 2): kartu per user dengan label tier + `Full access`; aksi rename, sandi, disable/enable, hapus (Tier 1 tak bisa dihapus/disable; tak bisa disable diri sendiri); tombol `Fitur` hanya di kartu Tier 2 membuka modal fitur per akun; tombol `Add Tier 2 Master` hanya untuk Tier 1
- `client/pages/activity.js` — Activity log viewer with filters
- `client/pages/logs.js` — System log viewer with filters
- `client/pages/transfer.js` — Transfer page: full list of uploads/downloads/transfers with controls
- `client/pages/api-access.js` — halaman API Access, 5 tab: API Keys, Settings, Endpoints (docs REST + isi cURL), S3 (bucket/auth/contoh rclone & aws cli, template rclone berparameter --s3-upload-cutoff 50M/--s3-chunk-size 25M/--s3-no-check-bucket, daftar endpoint S3), Test (penguji request)
- `client/pages/share-public.js` — Halaman publik `/link/<token>` (share link per file). Unggah ke folder share: file < 8 MB satu request ke `POST /link/<token>/upload`, file ≥ 8 MB dipecah klien lewat `POST /link/<token>/upload/init` + `PUT /link/<token>/upload/chunk` + `GET /link/<token>/upload/status` (sesi terikat token link; sandi/izin dicek tiap request)
- `client/pages/login.js` — Login form
- `client/pages/setup.js` — First-run wizard
- `client/components/sidebar.js` — Nav filtered by hasPageAccess, storage bar/donut, transfer summary, collapsed mode
- `client/components/transfer-panel.js` — Unified floating panel for uploads/downloads/transfers with pause/cancel, floating button when hidden; file >= 8 MB diunggah bertahap (slice + init/chunk/status), file kecil tetap satu request; unggahan bertahap bisa di-pause/resume — potongan yang sudah masuk tetap di sesi Drive, dan `init` memakai ulang sesi hidup lewat `clientKey` per item (unggahan < 8 MB tak bisa di-pause karena tak punya sesi). Unggahan bertahap yang dijeda/terputus juga dipulihkan setelah tab atau browser ditutup: metadata sesi (`clientKey`, `uploadId`, nama, ukuran) disimpan di localStorage `udrive-pending-uploads`, dan saat app dimuat `restorePendingUploads()` menanyakan offset ke Drive; resume meminta pengguna memilih ulang file yang sama (browser tak boleh menyimpan byte file) lalu lanjut dari offset itu; menaruh file yang sama (nama + ukuran sama, folder sama) ke antrean unggah juga melanjutkan item itu — tidak membuat unggahan kedua dari nol. Kalau server sudah restart (sesi resumable di memori proses hilang), item dibuang agar tak menggantung
- `client/components/logout-modal.js` — Confirmation modal
- `client/components/ai-chat.js` — AI chat drawer kanan (bubble kanan bawah): sesi tersimpan (localStorage + sinkron server), dropdown riwayat, markdown via `client/lib/ai-markdown.js`, kartu persetujuan Batal/Setujui/Selalu izinkan (Selalu izinkan = mode Auto; chip di baris input untuk balik ke Setujui)
- `client/components/context-menu.js` — Right-click menu with viewport boundary detection
- `client/components/breadcrumb.js` — Folder navigation breadcrumb

**Key design decisions:**
- Docker/native Bun is the only supported runtime.
- Endpoint protokol file: WebDAV (`/webdav`, Basic/Bearer/session) dan S3 path-style (`/s3`, API key sebagai access key). Keduanya berbagi Shared Folder yang sama, jadi bucket = folder bersama dan folder WebDAV = folder S3.
- Fitur File Share (unggah/halaman publik + admin + cleanup) sudah dihapus; yang tersisa hanya Share Link per file di My Drive (`/link/<token>`).
- DB abstraction: `src/db/local.js` wraps bun:sqlite with an async API so route code can consistently use `prepare().bind().first/all/run()`.
- All routes use `c.get('db')` for database and `c.env` for Google credentials.
- `createApp(db, envVars)` wires the DB instance and env into request context.
- Google Drive API uses direct REST fetch, not googleapis.
- TailwindCSS v4 dark mode: `@custom-variant dark (&:where(.dark, .dark *))` for class-based toggle.
- Vite proxy uses trailing slash (`/api/`, `/auth/`, `/dlink/`, `/link/`) to avoid matching files like `api.js`.
- Upload akun: My Drive memilih akun otomatis dengan sisa ruang live dari Drive, mengecualikan akun primary dan pemilik Shared Folder (keduanya hanya untuk membuat folder). Root Drive (`?accountId=`) tetap memakai akun yang dipilih.
- Transfer panel is global (persists across page navigation).
- Multi-select: Ctrl+Click (toggle), Shift+Click (range), long-press (mobile).
- `.btn-secondary` uses `@apply flex` which overrides `hidden` — use element replacement instead of class toggle.

## Database

SQLite at `data/udrive.db` (native, gitignored) or `/app/data/udrive.db` in Docker. Tables:

- `accounts` — OAuth tokens, storage quota, is_primary, card_color, file_count
- `settings` — Key-value settings
- `file_owners` — Maps file_id to account_id
- `users` — Username, password_hash, role (selalu `master`; tipe Slave dihapus), parent_id (null = Tier 1), disabled, session_timeout_hours
- `user_permissions` — Per-user permission grants
- `sessions` — Session tokens with expiry
- `ai_chat_sessions` — Chat sessions per user (title, updated_at, soft delete)
- `ai_messages` — Chat messages: session_id + client_id (append-only, idempoten antar perangkat); baris lama tanpa client_id = sesi `legacy`
- `activity_log` — User action tracking
- `system_log` — System event tracking
- `api_keys` — API key management (name, hash, prefix, permissions, rate_limit, expires_at)
- `api_rate_limits` — Rate limit tracking per key per minute window

Existing databases may contain old tables/permissions from prior builds. Avoid destructive migrations unless explicitly requested.

## Permission System

Hierarchical, grouped per page. Page is visible if user has at least 1 permission in that group.

```text
drive: drive:view, drive:upload, drive:download_browser, drive:download_background, drive:delete, drive:rename, drive:create_folder, drive:move, drive:copy, drive:preview, drive:view_uploader, drive:transfer_owner
trash: trash:view, trash:restore, trash:permanent_delete, trash:empty
storage: storage:view
accounts: accounts:view, accounts:view_email, accounts:add, accounts:remove, accounts:set_primary, accounts:refresh, accounts:import_export, accounts:color, accounts:clean_all
settings: settings:view, settings:edit, settings:keepalive, settings:database
admin: admin:view_users, admin:manage_users, admin:edit_permissions, admin:view_activity, admin:view_logs, admin:manage_api
```

Semua user adalah master → secara efektif selalu punya semua izin; sisa `user_permissions` hanya data lama. Old permission format (page:*, action:*) is auto-migrated on startup.

## Account Hierarchy (Master Tier 1 / Tier 2)

Satu deploy bisa menampung banyak "instance" UDrive: tiap master punya database drive sendiri, jadi tidak perlu deploy app terpisah.

- Hanya dua tipe: **Master Tier 1** (`parent_id` NULL) dan **Master Tier 2** (`parent_id` = Tier 1). Tipe Slave sudah dihapus — login hanya untuk `role = 'master'` (`src/middleware/auth.js`), dan migrasi mengubah user Slave lama (`parent_id` terisi) menjadi Master Tier 2 tanpa menyentuh datanya.
- Tier 1: root — melihat semua database drive dan satu-satunya yang bisa membuat akun (`POST /api/users`, `requireMaster`). Akun baru selalu Master Tier 2 di bawah pembuatnya.
- Tier 2: master dengan `parent_id` = Tier 1. Database drive sendiri (`accounts.owner_id` = id-nya). **Izin sama dengan Tier 1** (semua permission); pemisahan hanya di level data. Tidak bisa membuat/menghapus user.
- Fitur Tier 2: Tier 1 bisa mematikan fitur non-wajib (`api-access`) PER AKUN lewat `PUT /api/users/:id/features` (kunci settings `tier2_disabled_features:<id>`, default semua aktif; kunci global lama tanpa `:id` tetap jadi fallback baca supaya pembatasan lama tak mendadak terbuka); fitur wajib (My Drive, Transfers, Progress, Trash, Accounts, Settings, Users, Activity, Logs) tak bisa dimatikan (ditolak 400). UI: kartu settings global dihapus — tombol `Fitur` di kartu Tier 2 membuka modal per akun; baris `GET /api/users` membawa `disabled_features`. Enforcement: `tier2DisabledFeatures()` di `src/middleware/auth.js` → middleware admin `api-keys`, sakelar `apiEnabledFor`, dan client `canUseFeature()` (sidebar + guard rute + `restricted_features` di `/me`). Karena semua user master ber-izin penuh, `user_permissions` hanya tersisa untuk data lama (endpoint izin per user sudah dibuang).
- Penyaringan query lewat `scoped(user, sql)`, `scopePredicate(user)` dan `createdFilter(user)` di `src/middleware/auth.js`. Background job membawa `ctx.user` dari pembuat job.
- Folder bersama per pemilik: kunci settings `shared_folder_id:<owner_id>` (`src/services/shared-folder.js`); kunci legacy = Tier 1, tidak boleh terbaca Tier 2.
- API key terikat pembuatnya (`api_keys.user_id`); API v1 menyaring folder/akun sesuai pemilik key. Key Tier 1/legacy = global.
- Activity log difilter subpohon untuk Tier 2; system log terbuka untuk semua master.
- Export/import Database terbuka untuk semua master dan selalu terbatas irisan pemiliknya: akun `owner_id`-nya (root ikut `owner_id IS NULL` legacy), user anaknya (root ikut `parent_id IS NULL`), settings miliknya (lihat poin isolasi di atas), `file_owners` akunnya. Import = upsert tanpa DELETE; baris milik master lain, kunci settings di luar irisan, dan baris `role = master` dilewati (`src/routes/settings.js`).
- `requireMaster` (Tier 1 saja) hanya untuk: pembuatan Master Tier 2. `requireAnyMaster` = master mana pun (manajemen user dalam subpohonnya sendiri, export/import database).
- Isolasi data antar master: activity log difilter subpohon; system log (`system_log.user_id`) dan jobs/Transfer juga difilter subpohon — Tier 2 hanya melihat miliknya, hapus log/jobs pun hanya irisannya. Settings per master: Tier 2 baca/tulis hanya kunci `<key>:<id>` (kosong = default, tidak mewarisi setting Tier 1); root memakai kunci global. Kecuali: flag/toggle yang dikonsumsi background scheduler atau infra (keep-alive, download speed, api_enabled, OAuth) tetap global — edit Tier 2 tersimpan tapi tidak menggerakkan scheduler.
- Export/import settings mengikuti aturan yang sama: root = semua kunci global + `shared_folder_id:<id>-nya`; Tier 2 = semua kunci miliknya (`:<id>`).
- Tes: `bun test tests/tier-scope.test.js` dan `tests/tier-client.test.js`.

## API System

Public API at `/api/v1/*` authenticated via Bearer token (API key format: `udrive_` + 64 hex). Per-key permissions: `api:files:read`, `api:files:download`, `api:files:upload`, `api:files:write`, `api:files:transfer`, `api:accounts:read`. Rate limiting is per key and configurable.

## Deploy Targets

- **Native:** `bun run build && bun start` → `src/local.js` → Hono on @hono/node-server + bun:sqlite
- **Docker:** `docker compose up -d` → same Bun runtime, persistent volume at `/app/data`

## Docker

Multi-stage Dockerfile. Volume at `/app/data/` for DB persistence. Reads `.env` if present via docker-compose.

## Large Folder Deletion

Folder deletion is synchronous and uncapped. Very large folders can take a while; the request runs until done.
