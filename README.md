# UDrive

Unified Google Drive Manager — pool multiple free Google Drive accounts (15GB each) into one seamless storage interface.

## Screenshots

![My Drive](https://github.com/GegeDevs/udrive/blob/main/screenshots/My%20Drive.png?raw=true)

![Accounts](https://github.com/GegeDevs/udrive/blob/main/screenshots/Account.png?raw=true)

## Features

- **Unified File Manager** — Browse, upload, download, create folders, rename, delete, move, and copy files across multiple Google Drive accounts
- **Dual Download Mode** — Download via browser token links or background transfers with progress tracking
- **Transfer Ownership** — Move file ownership between accounts by copying to the target account and deleting the original
- **Transfer Panel** — Unified floating panel for uploads, downloads, and ownership transfers with pause/cancel support
- **Auto Storage Distribution** — Automatically selects an account with available space when uploading
- **Multi-Account Management** — Add accounts via OAuth or import/export rclone config
- **Shared Folder Concept** — One primary account shares a folder with all other accounts; all operations happen inside that shared space
- **Grid/List View** — Toggle between table and card view with lazy-loaded image thumbnails
- **File Preview** — View images, play videos with range request support, and read text files inline
- **Multi-Select** — Ctrl+Click, Shift+Click, or mobile long-press for bulk actions
- **Trash Management** — View and manage trashed files from all accounts
- **Keep-Alive** — Automatic activity generation to help keep Google accounts active
- **Authentication** — Master Tier 1 / Tier 2 role system with session tokens
- **Activity and System Logs** — Track user actions and system events with filters
- **Responsive Design** — Desktop sidebar and mobile bottom navigation
- **Dark/Light/Auto Theme** — Persisted theme preference
- **Timezone & Time Format** — Configurable timezone and 12/24-hour format
- **Account Colors** — Unique color per account card
- **Database Export/Import** — Migrate data between native or Docker deployments
- **API Access** — Public REST API with key-based auth, per-key permissions, rate limiting, and management UI
- **S3 API** — Path-style S3 at `/s3` (bucket `udrive` = Shared Folder), usable from rclone, s3fs, and aws cli; single PUT plus multipart upload
- **Docker/Native Deployment** — Runs as a Bun app with SQLite persistence

## Tech Stack

- **Backend:** Hono on Bun
- **Database:** SQLite via `bun:sqlite`
- **Frontend:** Vite, Vanilla JS, TailwindCSS v4
- **Auth:** PBKDF2 password hashing with Web Crypto API, session tokens via httpOnly cookies
- **Google API:** Direct REST API via `fetch` without the `googleapis` package

## Setup

### Prerequisites

- Bun 1.4+ recommended
- Google Cloud project with OAuth 2.0 credentials and Google Drive API enabled
- Docker, if using the recommended container deployment

### Installation

```bash
git clone https://github.com/GegeDevs/udrive.git
cd udrive
bun install
```

Create `.env`:

```env
PORT=3000
GOOGLE_CLIENT_ID=your-client-id
GOOGLE_CLIENT_SECRET=your-client-secret
```

The OAuth redirect URI is derived automatically from the domain you use to
access UDrive (e.g. `https://udrive.example.com/auth/callback`). Make sure
that exact URI is registered in your Google Cloud Console OAuth settings.
GOOGLE_REDIRECT_URI is no longer required.

## Development

```bash
bun run dev
```

This starts two servers:

- Vite dev server: `http://localhost:5173`
- Hono backend: `http://localhost:3000`

Use `http://localhost:5173` during development. Vite proxies `/api/`, `/auth/`, `/dlink/`, and `/link/` to the backend.

## Native Production

```bash
bun run build
bun start
```

Production runs on `http://localhost:3000`. The Bun server serves the built frontend from `dist/` and stores SQLite data at `data/udrive.db`.

## Docker

```bash
docker compose up -d
docker compose logs -f
```

Docker uses the same Bun runtime as native production:

- App port: `3000`
- Runtime command: `bun src/local.js`
- Persistent database volume: `udrive-db:/app/data`
- Optional `.env` file is loaded automatically by Compose

Stop the container:

```bash
docker compose down
```

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `PORT` | No | Server port, defaults to `3000` |
| `GOOGLE_CLIENT_ID` | Yes | Google OAuth 2.0 Client ID |
| `GOOGLE_CLIENT_SECRET` | Yes | Google OAuth 2.0 Client Secret |

The OAuth redirect URI is derived automatically from the request domain
(behind a reverse proxy it respects `X-Forwarded-Proto`/`X-Forwarded-Host`).

## First Run

1. Start the server with `bun run dev` or `bun start` after a production build.
2. Open `http://localhost:5173` in development or `http://localhost:3000` in production.
3. Create your Master account in the setup wizard.
4. Add Google Drive accounts from the Accounts page.
5. Set the first account as Primary.
6. Create or choose a shared folder in the Primary account's Drive.
7. Enter the Shared Folder ID in Settings.
8. UDrive will auto-share this folder with added accounts.

## Roles & Permissions

### Master Tier 1

- Root of the deployment: sees every drive database
- The only one that can create users (new users are Master Tier 2)
- Access Activity logs, System logs, User management, and API Access (keys, settings, endpoint docs, request tester)
- Session never expires

### Master Tier 2

- A master with its own drive database (accounts, shared folder, settings, storage, share links, API keys)
- Same permissions as Tier 1; the separation is only at the data level
- Cannot create or delete users; the Users page is hidden for it

## API Access

UDrive provides a public REST API under `/api/v1/*`.

Create API keys from the **API Access** page and use them as Bearer tokens:

```bash
curl -H "Authorization: Bearer udrive_your_api_key_here" \
  http://localhost:3000/api/v1/files
```

Available API permissions:

| Permission | Description |
|-----------|-------------|
| `api:files:read` | List and get file metadata |
| `api:files:download` | Download files |
| `api:files:upload` | Upload files |
| `api:files:write` | Create folders, rename, move, copy, delete |
| `api:files:transfer` | Transfer file ownership |
| `api:accounts:read` | List accounts and storage info |

## How It Works

- **Primary Account** owns the shared folder and is used for listing/reading files.
- **Non-primary Accounts** are used for uploads, so quota is charged to the uploader account.
- **Delete** uses the file's owner account, auto-detected via Drive API if not tracked locally.
- **Folder Delete** runs synchronously; large folders can take a while but are no longer capped.
- **Transfer Ownership** copies a file to the target account, deletes the original, and updates local ownership mapping.
- **Storage** is tracked per account and displayed in progress bars and donut charts.

## Project Structure

```text
udrive/
├── src/                  # Backend (Hono on Bun)
│   ├── app.js            # Hono app factory and route mounting
│   ├── local.js          # Bun/Docker entrypoint
│   ├── db/               # SQLite DB factory and bun:sqlite wrapper
│   ├── middleware/        # Auth and API auth middleware
│   ├── routes/           # API routes
│   │   ├── auth.js       # OAuth flow
│   │   ├── files.js      # File CRUD
│   │   ├── accounts.js   # Account management
│   │   ├── settings.js   # App settings
│   │   ├── users.js      # User management
│   │   ├── activity.js   # Activity logs
│   │   ├── logs.js       # System logs
│   │   ├── api-keys.js   # API key management
│   │   └── api-v1.js     # Public API endpoints
│   └── services/         # Business logic and Google Drive integration
├── client/               # Frontend (Vanilla JS SPA)
│   ├── main.js           # App entry, routing, auth flow
│   ├── router.js         # Hash-based router
│   ├── api.js            # Fetch wrapper
│   ├── auth-state.js     # Permission helpers
│   ├── components/       # Reusable UI
│   └── pages/            # Page views
├── data/                 # SQLite database (native, gitignored)
├── dist/                 # Built frontend assets
├── scripts/              # Build metadata scripts
├── Dockerfile
└── docker-compose.yaml
```

## Google OAuth Setup

1. Go to [Google Cloud Console](https://console.cloud.google.com/).
2. Create a new project or select an existing project.
3. Enable the **Google Drive API**.
4. Go to **Credentials** > **Create Credentials** > **OAuth 2.0 Client ID**.
5. Application type: **Web application**.
6. Add authorized redirect URI: `http://localhost:3000/auth/callback` or your production URL.
7. Copy the Client ID and Client Secret to `.env`.

## License

GPL-3.0
