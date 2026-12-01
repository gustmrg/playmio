# 7. Headless Node.js server and PWA for mobile streaming

- Status: accepted
- Date: 2026-12-01

## Context

Playmio is built with Electron for desktop playback of local audio files, torrents, and YouTube. Users who organize a local music library with Playmio also want to stream that library from a phone away from home (for example, at the gym) without paying for a streaming service or building a separate native mobile app.

Electron cannot run on Android or iOS, and the desktop app serves audio exclusively over the internal `playmio://` protocol. However, the core library modules (`electron/library.ts`, `electron/folders.ts`, `electron/metadata.ts`, and `electron/audio.ts`) already run on plain Node.js without importing Electron, and the frontend is a standard React/Vite application.

## Decision

1. Add a headless Node.js server under `server/` that reuses `LocalLibrary`, `FolderWatchers`, `audioResponse`, and `coverResponse` directly, with no Electron dependency.
2. Expose a small HTTP API alongside the static Vite build (`dist/`):
   - `GET /health` for container health checks (always unauthenticated).
   - `GET /api/auth/status`, `POST /api/auth/login`, and `POST /api/auth/logout` for optional password authentication using an `HttpOnly; SameSite=Lax` signed session cookie (so `<audio>` and `<img>` elements authenticate automatically).
   - `GET /api/library` and `PUT /api/preferences` (serialized through the same single-writer queue pattern as the Electron main process).
   - `GET /api/events` (Server-Sent Events) to push watched-folder updates (`library:tracks` and `library:moved`).
   - `GET`/`HEAD /media/track/:id` and `/media/cover/:name` reusing the existing byte-range and cover handlers.
3. Package the server as a `linux/arm64` Docker image for self-hosting on a Raspberry Pi (or any Linux host) behind Tailscale (`tailscale serve` provides automatic HTTPS required by PWAs without opening router ports).
4. Keep the Electron desktop app unchanged by introducing a transport adapter in the renderer that switches between `window.desktop` (`playmio://`) and the remote HTTP/SSE API (`/api/*`, `/media/*`).

## Consequences

- One codebase powers both the Electron desktop player and the self-hosted mobile PWA, sharing library JSON format, tag edits, playlists, and byte-range audio streaming.
- Sessions survive server restarts and container updates by persisting a generated HMAC secret in the data directory (`session.secret`).
- The headless server focuses on local watched folders; desktop-only capabilities (native pickers, in-app Electron updater, Discover/torrent/YouTube) remain in Electron unless explicitly added later.
- PWAs require HTTPS; running behind `tailscale serve` (or another TLS reverse proxy) is mandatory for installation, Service Worker registration, and Media Session on mobile browsers.

## Alternatives considered

- **Native mobile app (React Native / Flutter).** Better background audio and offline storage on iOS, but requires maintaining a second UI codebase and app store / sideloading distribution.
- **OpenSubsonic API compatibility.** Allows using existing native mobile players (Symfonium, Amperfy), and remains possible later, but does not preserve Playmio's own UI and playlist/tag workflow out of the box.
- **Expose the desktop app directly over the network.** Requires leaving a personal desktop computer awake; a headless container on a Raspberry Pi is far more reliable for daily mobile streaming.
