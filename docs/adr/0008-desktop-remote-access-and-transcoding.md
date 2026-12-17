# 8. Desktop remote access, on-demand transcoding, and remote YouTube playback

- Status: accepted
- Date: 2026-12-17

## Context

[ADR 7](0007-headless-server-and-pwa.md) introduced a headless Node.js HTTP server and PWA for streaming a local library from a Raspberry Pi. Many listeners, however, maintain their library directly on their desktop computer and want to enable mobile access from the desktop UI without running a second headless server right away. In addition, mobile playback on iOS over cellular networks requires:

- **Bandwidth and iOS codec compatibility:** iOS Safari's `<audio>` element cannot play OGG, Opus, or WebM streams (including many YouTube audio streams) and struggles with lossless FLAC/WAV over cellular connections. It also requires `Accept-Ranges: bytes` and `Content-Length` for reliable playback and seeking.
- **YouTube library parity:** Libraries often mix local audio files with YouTube tracks and livestreams.
- **Desktop availability:** Personal computers may suspend while the user is away from the desk unless prevented explicitly.

## Decision

1. **Embed the shared HTTP server inside Electron:** Expose an opt-in **Settings → Remote access** (`Configurações → Acesso remoto`) panel that runs `createPlaymioServer` from `server/http.ts` inside `electron/main.ts`, sharing the same `LocalLibrary` instance and single-writer mutation queue (`enqueue`). Remote access stays disabled by default, binds to `127.0.0.1` by default (for `tailscale serve`), requires a password (stored encrypted in a separate `remote-access.json` file via Electron `safeStorage`, never in `library.json`), and can optionally engage Electron's `powerSaveBlocker("prevent-app-suspension")`.
2. **On-demand transcoding with a bounded LRU disk cache (`electron/transcode.ts`):** When a remote client requests `quality=mobile` (128 kbps) or `quality=high` (192 kbps), transcode via `ffmpeg` to a faststart M4A/AAC (`-movflags +faststart`, `audio/mp4`) file in a temporary cache directory. Serve cached files through the existing byte-range handler so iOS Safari gets full `206 Partial Content` seeking. Bypass re-encoding for files that are already iOS-compatible (MP3/M4A/AAC) at or below the target bitrate, and fall back to the original file if `ffmpeg` is unavailable.
3. **Server-side YouTube VOD and live routes (`/media/youtube/:id`, `/media/live/:id`):** Serve YouTube tracks directly as media URLs so mobile browsers do not run an async resolution call before `audio.play()`. Transcode VOD streams into the M4A cache when `mobile`/`high` is requested (avoiding IP-bound Googlevideo URLs and WebM/Opus failures on iOS), proxy with `Range` and one-time refresh for `original`, and reuse `LiveStreams` (ADTS AAC) for livestreams with abort-on-disconnect cleanup.

## Consequences

- The same HTTP server core, transcoding cache, and YouTube routes power both the desktop app and the headless Raspberry Pi / Docker deployment, allowing seamless migration from desktop to Raspberry Pi later.
- Remote clients cannot read or modify desktop remote-access credentials because `remote-access.json` stays isolated from `library.json` and `/api/preferences`.
- Playlist, favorite, and tag changes made from a phone sync immediately back to the open desktop window via IPC (`library:preferences`).
- Transcoding uses temporary disk space bounded by a configurable LRU limit (default 512 MB) and requires `ffmpeg` (and `yt-dlp` for YouTube).

## Alternatives considered

- **Streaming raw piped `ffmpeg` stdout without caching:** Avoids disk usage, but lacks `Content-Length` and byte-range seeking, which breaks or degrades playback on iOS Safari.
- **Exposing a separate standalone process alongside Electron:** Risks concurrent JSON writes to `local-library.json` and complicates password and lifecycle management for desktop users.
- **Transcoding exclusively on the client (WebAssembly ffmpeg):** High mobile battery/CPU cost and unreliable in iOS background audio sessions.
