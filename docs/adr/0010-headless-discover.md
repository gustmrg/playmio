# 10. Discover and torrent saving on the headless server

- Status: accepted
- Date: 2026-12-31

## Context

[ADR 7](0007-headless-server-and-pwa.md) introduced the headless Node.js server for self-hosting Playmio on a Raspberry Pi, and [ADR 8](0008-desktop-remote-access-and-transcoding.md) embedded the same HTTP server inside the desktop app. Initially, Discover (searching a user-configured Prowlarr or Torznab indexer, streaming torrents on demand, and saving selected tracks to the library) remained desktop-only.

Listeners running a headless Raspberry Pi 24/7 want to search their own Prowlarr or Jackett instance, preview tracks, and save albums straight into the Pi's library from their phone or browser without keeping a desktop computer running.

## Decision

1. **Reuse `electron/discover.ts` and `electron/torrent.ts` on the headless server:** `server/index.ts` creates a `TorrentEngine` using the exact same stream-only rules from [ADR 2](0002-stream-only-torrents.md) (single active torrent for playback, 10-second idle eviction, cache wiped on startup and destroyed on shutdown, no seeding after playback or saving). Active torrents upload as well as download while streaming or saving.
2. **Expose authenticated Discover and torrent HTTP routes in `server/http.ts`:** Only when the host passes `options.discover`:
   - `GET /api/discover/status` reports whether Discover is enabled, whether HTTP clients may configure the indexer, and the active save folder.
   - `POST /api/discover/search`, `POST /api/torrent/expand`, `POST /api/torrent/prepare`, `POST /api/torrent/release`, `POST /api/torrent/stop`, `POST /api/torrent/save`, and `POST /api/torrent/save-track` run outside the serialized library mutation queue and return `./media/track/<id>` URLs served through `audioResponse(request, library, discover.torrents)`.
   - `torrent:progress` and `torrent:saved` events are pushed over `/api/events` (SSE), alongside `library:tracks` when saved files are imported.
3. **Keep indexer settings scoped to the headless server (`allowSettings: true`):**
   - `PUT /api/discover/settings` and `POST /api/discover/test` are enabled only when `options.discover.allowSettings` is true (the headless server).
   - `PATCH /api/preferences` continues to ignore `discover` ([ADR 9](0009-preference-patches.md)), and `GET /api/library` redacts `discover` when `allowSettings` is false so mobile clients connected to the desktop app's embedded server cannot read or alter desktop indexer credentials.
   - Optional environment variables (`PLAYMIO_DISCOVER_PROVIDER`, `PLAYMIO_DISCOVER_URL`, `PLAYMIO_DISCOVER_API_KEY`, `PLAYMIO_DISCOVER_CATEGORIES`) can seed settings on startup when no indexer is configured yet.
4. **Default save directory inside `/data` (`PLAYMIO_SAVE_DIR`):** Because Docker deployments mount `/music` read-only (`:ro`) so existing source files are never modified, `PLAYMIO_SAVE_DIR` defaults to `<dataDir>/downloads` (`/data/downloads` in Docker), which is writable and persists across restarts. Saved files are imported into `library.json` via `library.addFiles`.
5. **Prebuilt `node-datachannel` binary in Docker:** `Dockerfile` keeps `--ignore-scripts` for `npm ci` and runs `prebuild-install -r napi` only for `node-datachannel`, followed by a smoke import of `webtorrent`, so multi-arch `linux/arm64` and `linux/amd64` images work without a C++ toolchain.

## Consequences

- Self-hosted Raspberry Pi deployments gain the full Discover workflow (indexer setup, search, instant streaming, saving albums/tracks, and stopping downloads) from both desktop browsers and the mobile PWA.
- Existing `docker-compose.yml` deployments with `/music:ro` work without changing volume mounts; saved tracks land in `/data/downloads` and appear immediately in the PWA and OpenSubsonic clients.
- The desktop embedded remote server (`electron/remote.ts`) keeps Discover disabled by default so mobile clients do not control or read desktop indexer settings.
- Live torrent streams serve raw torrent bytes via `/media/track/<id>` with byte-range support; formats that iOS Safari cannot decode natively (such as FLAC/OGG) transcode on demand once saved to the library.

## Alternatives considered

- **Requiring a separate torrent client (qBittorrent/Transmission) and Lidarr:** Works for automated downloads, but loses Playmio's integrated search, instant stream preview, and stream-only no-seeding policy.
- **Mounting `/music` read-write by default:** Would allow saving directly into the user's source music directory, but weakens the read-only protection around imported music folders in Docker. Users who want that can opt in by mounting `/music` writable and setting `PLAYMIO_SAVE_DIR`.
- **Enabling Discover settings editing on the desktop embedded server too:** Conflicts with [ADR 8](0008-desktop-remote-access-and-transcoding.md) and [ADR 9](0009-preference-patches.md), which keep desktop indexer credentials local to the Electron window.
