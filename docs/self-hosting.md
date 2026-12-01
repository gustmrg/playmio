# Self-hosting on Raspberry Pi (Tailscale + Docker)

Playmio includes a headless Node.js server (`server/index.ts`) that serves your local music library and the web/PWA interface over HTTP, reusing the same library format, watched folders, and byte-range audio streaming as the desktop app.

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
| `PLAYMIO_DATA_DIR` | `./data` (`/data` in Docker) | Stores `library.json`, `covers/`, and `session.secret` |
| `PLAYMIO_MUSIC_DIRS` | *(empty)* (`/music` in Docker) | Comma- or path-delimiter-separated folders to index and watch |
| `PLAYMIO_STATIC_DIR` | `../dist` (`/app/dist` in Docker) | Built frontend directory |
| `PLAYMIO_PASSWORD` | *(empty)* | Enables session-cookie authentication when set |
| `PLAYMIO_SESSION_SECRET` | *(auto-generated)* | HMAC secret for signing session cookies; persisted in `session.secret` if omitted |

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
