<div align="center">

# Constella Server

Run your own Constella workspace with accounts, rooms, shared assets, LAN discovery and real-time editing through Yjs.

[Quick start](#quick-start) · [Docker](#docker) · [Upgrading](#upgrading-and-compatibility) · [API](docs/API.md) · [Frontend](https://github.com/TiiJeiJ8/Constella) · [简体中文](README.md)

</div>

## Version

This branch targets [Constella Server 1.5.0](./package.json). Upgrade the client and server together to scope personal AI settings to each service and account.

## Runtime Requirements

| Deployment | Runtime |
| --- | --- |
| Standalone server | Node.js `22.12.0` and npm `>=9` |
| Docker | Node.js `22.12.0` inside the image |
| Desktop development | System Node.js |
| Default Windows x64 desktop build | Electron `45.7.0` runs the backend in a `utilityProcess` using its built-in Node.js runtime. No separate installation is needed. |

> [!NOTE]
> Since `v1.0.0`, the legacy `pkg`/`exe` packaging path is removed.
> For standalone deployments, install Node.js on the host and provide `dist/`, `config/` and production dependencies.

## Current Capabilities

- Express API service with prefix `/api/v1`
- Health endpoint and discovery metadata
- Auth: register, login, refresh token
- Room lifecycle: create/list/detail/join/invite/permission update/delete
- Asset APIs: upload/list/delete under room scope
- Yjs websocket relay mounted in the same server process
- Room relay token generation for websocket auth
- Persistent snapshot listing, creation, retrieval, deletion, and server-authorized restore/sync
- LAN discovery publisher (Bonjour/mDNS)
- Database maintenance tasks (snapshots/tokens/orphan assets)

## Service Lifecycle

The embedded backend runs in a separate process. It reports readiness, the actual port and an instance ID to the desktop app only after storage and collaboration have initialized and HTTP is listening. The home screen uses this identity to recognize multiple addresses for the same service. Failed starts can be retried manually.

During graceful shutdown, the server stops accepting connections and running maintenance tasks, closes collaboration sessions, finishes persisting Yjs data, stops LAN announcements and releases network and database resources. Standalone deployments require neither Electron nor a parent process.

## Data & Persistence (Current)

- Business database: `memory` or `sqlite` (production defaults to SQLite)
- Yjs persistence: `leveldb` or `memory`

## API / Network Basics

- HTTP base: `http://<host>:<port>/api/v1`
- Health check via `GET /api/v1/health`. Deploy the full `dist/` directory, including the version written to `dist/package.json` at build time.
- [`GET /api/v1/auth/identity`](./docs/API.md) accepts a Bearer access token and returns `serviceId` and `userId`.
- Yjs websocket default path: `/ws`

## Config Loading Rule

The server reads configuration from `CONSTELLA_CONFIG_DIR`, or from `config/` under its working directory when no override is provided. It uses `config/{NODE_ENV}.yaml` when present and otherwise uses `config/default.yaml`. Each environment file is complete and is loaded independently.

`config/production.yaml` selects SQLite and LevelDB. The paths are relative to the service working directory: `data/db/constella.db`, `data/yjs/`, and `uploads/`. Set `PORT`, `API_PREFIX`, `CORS_ORIGIN`, and `LOG_LEVEL` through environment variables. CORS accepts exact origins separated by commas, such as `https://notes.example.com,http://localhost:5173`. Add `null` explicitly when an Electron `file://` client needs access to a separately deployed backend.

## JWT Secret (Packaged Distribution)

To prevent token forgery risks, the server no longer uses any hardcoded fallback JWT secret.

JWT secret resolution:

1. The Electron desktop app obtains a secret from `safeStorage`.
2. Standalone and Docker deployments use `JWT_SECRET_FILE` or `JWT_SECRET`.
3. Local development generates an in-memory random secret when neither environment variable is set.

Windows desktop storage path:

- `%APPDATA%/Constella/jwt-key-v1.json` (encrypted with Windows DPAPI through Electron `safeStorage`)

The local config directory can be overridden with `CONSTELLA_USER_CONFIG_DIR`.

Notes:

- A desktop app migrates the existing plaintext key from `config.local.yaml` into encrypted storage on first launch, preserving the key and existing sessions, then removes the plaintext value.
- Production requires a valid secret of at least 32 characters from `JWT_SECRET_FILE` or `JWT_SECRET`. Invalid values, simultaneous sources, or a missing source stop startup.
- Local development secrets exist only for the current process. Restarting the server requires users to sign in again. Set `JWT_SECRET` to retain sessions between development runs.
- Placeholder values like `your_jwt_secret_key` and `your_jwt_secret_key_change_in_production` are treated as unsafe and rejected.
- Test environment (`NODE_ENV=test`) still allows the testing secret to keep automated tests stable.

## Quick Start

```bash
cd server
npm ci
npm run dev
```

## Production Run

```bash
npm ci
npm run build
npm run start:prod
```

After building, the server can also be started from its service directory with the production environment set explicitly.

```bash
NODE_ENV=production node dist/server.js
```

## Docker

The Docker build and runtime stages use `node:22.12.0-bookworm-slim`. Compilation tools stay in build stages, while the final image contains production dependencies and runs as the `node` user. Compose provides one `core` service.

Copy `.env.example` to `.env` in `server/` and set `JWT_SECRET` and `CORS_ORIGIN`. Generate a secret with `openssl rand -hex 48`. The example values are empty, so Compose reports missing settings.

For a Docker Secret, save the secret in a protected host file, set `CONSTELLA_JWT_SECRET_PATH`, then run `docker compose -f docker-compose.yml -f docker-compose.secrets.yml up -d --build`. The overlay mounts the file read-only at `/run/secrets/constella_jwt` and sets `JWT_SECRET_FILE`. Do not set both `JWT_SECRET` and `JWT_SECRET_FILE`.

```bash
docker compose up -d --build
docker compose ps
docker compose logs --tail=100 core
```

The default host port is 3000 and can be changed with `PORT` in `.env`. The container health check requests `/health` and reports healthy when the service is ready.

Five named volumes preserve SQLite business data, Yjs LevelDB data, uploaded files, logs, and local runtime configuration. `docker compose down` retains them for the next startup; `docker compose down --volumes` deletes them. Back up the volumes and the active JWT secret before upgrading.

Stop writes with `docker compose stop core` before copying the SQLite, Yjs, uploads, and runtime-configuration volumes. Restore that set while the service is stopped, then start it and verify login, rooms, and canvas data. Restore SQLite, LevelDB, and uploaded files from the same stopped-service backup.

mDNS publishing through Docker Desktop or a bridge network usually does not reach the host LAN. Clients can enter the host IP and port or a reverse-proxy HTTPS URL manually. Internet deployments need an HTTPS/WSS reverse proxy that forwards `/api/v1`, `/ws`, and `/uploads`.

## Upgrading and Compatibility

### Service identity and personal AI settings in 1.5.0

On first startup, SQLite creates the `service_identity` table and persists a service ID automatically. Existing rooms open directly. Keep the same database when upgrading, restoring or moving the original service. In `memory` mode the ID lasts for one process. Clients verify the service and account after login. If verification fails on an older server, upgrade it and verify again under Settings → AI providers.

Clients contact the selected provider directly for model discovery and text generation. Provider fees may apply. Core handles identity, room permissions and synchronization of accepted nodes. All model and key configuration lives on the client. Browser clients also need the provider to allow cross-origin requests.

**When creating an independent service from a database copy**, the copy inherits the original ID. Run these steps only on the clone. If the copy predates this feature, start it once on the new version to create the table. Stop the clone, back it up, confirm the database path and run the [rotation script](./scripts/rotate-service-identity.cjs) from the server source directory with dependencies installed.

```bash
node scripts/rotate-service-identity.cjs --database /path/to/clone/constella.db --confirm-new-service
```

Restart the clone, sign in again and configure personal connections for the new service. Keep the original ID for an upgrade or relocation.

### Desktop runtime change

The default desktop build no longer bundles a separate `node.exe`. This runtime change preserves HTTP, WebSocket and storage formats. No manual database conversion is required. Production CORS and JWT configuration requirements still apply to self-hosted servers and Docker deployments.

Before upgrading, stop the service and back up SQLite, LevelDB, uploads, configuration and the active JWT secret together. The desktop app keeps `backend/` and `jwt-key-v1.json` in its user data directory and migrates any legacy plaintext key from `config.local.yaml` on upgrade. Backing up only the installation directory is not enough.

### 1.4.2 Upgrade and Compatibility

- Login uses the username / User ID through `username`. Legacy `{ email: "<username>", password }` requests remain valid; an explicit `username` takes precedence. Registration checks duplicate usernames and email addresses separately.
- Before listening, startup converts plaintext refresh-token rows to SHA-256 digests one at a time. Interrupted migrations resume and existing digests are not hashed twice. Client tokens, lifetimes and refresh responses are unchanged. Back up the business database and active secret before upgrading; do not roll a migrated database back to a plaintext-only backend.
- Production defaults to SQLite. Existing memory-only data is not automatically imported. The desktop app stores mutable backend data in `backend/` under its user-data directory. Back up and move any older installation-directory data while the application is stopped.
- Persistent snapshots reuse `room_documents` and `snapshotRetention`. See [API](./docs/API.md) for list, detail, create, delete and server-authorized restore. Restore waits for Yjs persistence before success.
- Membership removal or capability downgrade closes all existing room connections for the affected member. Reconnection checks current permissions.
- CI builds (including type checks) and runs Jest on Node 20.19.0 / 22.12.0. Docker uses Node 22.12.0.

## Key Scripts

- `npm run dev` - development server using persistent SQLite at `data/constella-dev.db`
- `npm run dev:sqlite` - explicit compatibility command for the same SQLite configuration
- `npm run build` - compile TypeScript to `dist/`
- `npm run start` - start from `dist/server.js`
- `npm run start:prod` - production mode start
- `npm test -- --runInBand` - backend regression tests

## Docs

- [API](./docs/API.md)
- [Error Codes](./docs/ERROR_CODES.md)
- [Room Settings](./docs/ROOM_SETTINGS.md)
- [Database](./docs/DATABASE.md)
- [Database Usage](./docs/DATABASE_USAGE.md)

## License

[Apache License 2.0](./LICENSE)
