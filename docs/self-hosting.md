# Remote Access & Self-hosting (Desktop, Raspberry Pi, Tailscale)

Playmio can stream your library to your phone in two ways using the exact same HTTP/PWA server:

1. **From the Desktop app (easiest — no terminal needed):** Open **Settings → Remote access** (`Configurações → Acesso remoto`), set a password, enable the server (keep the default `127.0.0.1` bind for Tailscale), and click **Publicar com Tailscale HTTPS** to run `tailscale serve` automatically and display your ready-to-copy `https://<host>.<tailnet>.ts.net` URL. Optionally keep **Prevent sleep** enabled so your PC stays awake while you are away. *(On Linux, if Tailscale denies non-root Serve changes, Playmio shows the one-time `sudo tailscale set --operator=<user>` command to grant permission.)*
2. **From a headless Raspberry Pi / Linux server (24/7):** Run `server/index.ts` directly or with Docker Compose as described below. Because both modes share the same library format and HTTP API, you can start on your desktop and move your library to a Raspberry Pi later.

## Self-hosting on Raspberry Pi (Tailscale + Docker)

Playmio includes a headless Node.js server (`server/index.ts`) that serves your local music library, YouTube tracks, Discover torrent search/streaming/saving, and the web/PWA interface over HTTP, reusing the same library format, watched folders, transcoding cache, and byte-range audio streaming as the desktop app.

## Prerequisites

- A Raspberry Pi (or Linux host) with **Docker** and **Docker Compose**.
- **Tailscale** installed on both the Raspberry Pi and your phone, with MagicDNS and HTTPS enabled in your Tailscale admin console.
- A folder containing your local audio files on the host (mounted read-only so Playmio never modifies or deletes source files).

## Quick start

1. Copy [`docker-compose.yml`](../docker-compose.yml) to a directory on your Raspberry Pi (for example, `~/playmio`).
2. Create a `.env` file next to it:

   ```dotenv
   PLAYMIO_MUSIC_PATH=/path/to/your/music
   PLAYMIO_DATA_PATH=/path/to/playmio-data
   PLAYMIO_PASSWORD=choose-a-strong-password
   ```

   Leave `PLAYMIO_PASSWORD` empty only if you rely solely on your private Tailscale network and want no login prompt.

3. Start the container:

   ```bash
   docker compose up -d
   ```

4. Expose it over HTTPS on your tailnet with `tailscale serve`:

   ```bash
   tailscale serve --bg 3847
   ```

   Tailscale prints an `https://<host>.<tailnet>.ts.net` URL with an automatic TLS certificate. Open that URL on your phone and install Playmio to your home screen.

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `PLAYMIO_HOST` | `127.0.0.1` (`0.0.0.0` in Docker) | Address to bind |
| `PLAYMIO_PORT` | `3847` | HTTP port |
| `PLAYMIO_DATA_DIR` | `./data` (`/data` in Docker) | Stores `library.json`, `covers/`, `downloads/`, and `session.secret` |
| `PLAYMIO_MUSIC_DIRS` | *(empty)* (`/music` in Docker) | Comma- or path-delimiter-separated folders to index and watch |
| `PLAYMIO_SAVE_DIR` | `<dataDir>/downloads` (`/data/downloads` in Docker) | Writable directory where saved Discover torrents are stored and imported |
| `PLAYMIO_TORRENT_CACHE_DIR` | `<dataDir>/torrent-cache` | Temporary torrent cache wiped on startup, eviction, and shutdown |
| `PLAYMIO_DISCOVER_PROVIDER` | `prowlarr` | Optional initial Discover provider (`prowlarr` or `torznab`) when not yet configured in `library.json` |
| `PLAYMIO_DISCOVER_URL` | *(empty)* | Optional initial Prowlarr or Torznab URL to seed on startup |
| `PLAYMIO_DISCOVER_API_KEY` | *(empty)* | Optional initial indexer API key to seed on startup |
| `PLAYMIO_DISCOVER_CATEGORIES` | `3000` | Optional initial indexer category filter |
| `PLAYMIO_STATIC_DIR` | `../dist` (`/app/dist` in Docker) | Built frontend directory |
| `PLAYMIO_PASSWORD` | *(empty)* | Enables session-cookie authentication when set |
| `PLAYMIO_SESSION_SECRET` | *(auto-generated)* | HMAC secret for signing session cookies; persisted in `session.secret` if omitted |
| `PLAYMIO_TRANSCODE_CACHE_DIR` | `<dataDir>/transcode-cache` | Temporary LRU cache for transcoded M4A/AAC files |
| `PLAYMIO_TRANSCODE_MAX_MB` | `512` | Maximum disk cache size in MB for transcoded files (`0` disables transcoding) |

## Mobile audio quality and iOS compatibility

Remote clients can switch between **Móvel (128k)**, **Alta (192k)**, and **Original** in the player (mobile browsers default to `128k`). When transcoding is requested, the server uses `ffmpeg` to produce a faststart M4A/AAC file (`audio/mp4`) in a temporary LRU cache so iOS Safari gets full byte-range seeking and significantly lower mobile data usage for FLAC, WAV, OGG, Opus, and high-bitrate files. Files that are already iOS-compatible (MP3/M4A/AAC) at or below the target bitrate are served without re-encoding.

## Discover (Prowlarr / Jackett) on the headless server

The headless server supports **Discover** directly from the web/mobile PWA:

1. Open **Descobrir** → **Configurar indexador** (or **Configurações → Indexador**) and enter your Prowlarr or Jackett (Torznab) address and API key. *(You can also seed them on first start via `PLAYMIO_DISCOVER_URL` and `PLAYMIO_DISCOVER_API_KEY`.)*
2. Search your indexer, preview tracks by streaming, or click **Salvar álbum** / **Salvar na biblioteca** to download selected audio files into `PLAYMIO_SAVE_DIR` (`/data/downloads` by default, so `/music` can stay mounted read-only). Saved files are automatically imported into `library.json` and become available in the PWA and OpenSubsonic apps.
3. Torrents follow the same stream-only policy as the desktop app ([ADR 2](adr/0002-stream-only-torrents.md)): active torrents upload as well as download while streaming or saving, idle torrents are evicted, and the cache is wiped on restart and shutdown.

## YouTube tracks and livestreams

When `yt-dlp` and `ffmpeg` are installed on the host (included in the Docker image), YouTube tracks in your library also play on mobile clients:
- Regular videos stream via `/media/youtube/:id` (proxied with `Range` support for `Original`, or transcoded into the faststart M4A cache for `Móvel`/`Alta` to guarantee iOS compatibility and avoid IP-bound stream URLs).
- Livestreams stream via `/media/live/:id` as raw ADTS AAC remuxed by `ffmpeg`, stopping the `ffmpeg` process as soon as playback is paused or disconnected.

## Native iOS and Android apps (OpenSubsonic API)

In addition to the built-in PWA, Playmio exposes an **OpenSubsonic** compatible REST API under `/rest/*` (both from the embedded Desktop remote server and the headless Raspberry Pi server). This lets you use native mobile players with reliable background audio, offline playlist caching, Bluetooth/CarPlay/Android Auto integration, and automatic cellular bitrate limits:

- **iOS:** [Amperfy](https://apps.apple.com/app/amperfy-music/id1530145038) or **Arpeggi**
- **Android:** **Symfonium** or **Tempo**

To connect:
1. **Server URL:** your Tailscale HTTPS URL (for example, `https://<host>.<tailnet>.ts.net`).
2. **Username:** any non-empty name (for example, `playmio`).
3. **Password:** the remote-access password configured in Playmio (**Settings → Remote access** or `PLAYMIO_PASSWORD`).

Supported features include artists, albums, songs, tag edits, cover art, search, favorites (`star`/`unstar`), recents (`scrobble`), playlist CRUD, YouTube tracks, and `maxBitRate` transcoding.

Playlists, favorites, recents, and tag edits changed on one device appear on the others while they are connected, and a phone catches up when it reconnects. If two devices edit the same playlist at the same time, the last one to save wins.

## Running locally without Docker

```bash
npm run build
PLAYMIO_MUSIC_DIRS=/path/to/music PLAYMIO_PASSWORD=secret npm run server
```

## Automatic updates (GHCR + Watchtower)

Publishing a GitHub Release (or running **Actions → Server image → Run workflow**) builds and pushes a multi-arch (`linux/arm64`, `linux/amd64`) image to `ghcr.io/gustmrg/playmio:latest`.

The included [`docker-compose.yml`](../docker-compose.yml) runs **Watchtower** with `--label-enable --cleanup --interval 300`:
- Only containers with `com.centurylinklabs.watchtower.enable=true` (Playmio) are checked and restarted.
- Old images are cleaned up automatically so the Raspberry Pi SD card does not fill up.
- Because the session signing secret is persisted in `/data/session.secret`, active phone sessions stay logged in across updates.
