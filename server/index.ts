import path from "node:path"
import { cleanDiscoverSettings, isDiscoverConfigured, isIndexerUrl } from "../electron/discover.ts"
import { LocalLibrary } from "../electron/library.ts"
import { FolderWatchers } from "../electron/folders.ts"
import { LiveStreams } from "../electron/live.ts"
import { TorrentEngine } from "../electron/torrent.ts"
import { DEFAULT_MAX_CACHE_BYTES, TranscodeCache } from "../electron/transcode.ts"
import { COMPATIBLE_STREAM_FORMAT, createYouTubeResolver, resolveStream } from "../electron/youtube.ts"
import { loadOrCreateSessionSecret } from "./auth.ts"
import { createPlaymioServer } from "./http.ts"

// Splits PLAYMIO_MUSIC_DIRS by OS path delimiter or comma so Docker Compose
// users can pass `/music` or `/music/rock,/music/electronic`.
function parseMusicDirs(raw: string | undefined): string[] {
  if (!raw) return []
  return raw
    .split(new RegExp(`[${path.delimiter === ";" ? ";" : ":" },]`))
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => path.resolve(entry))
}

async function main() {
  const host = process.env.PLAYMIO_HOST?.trim() || "127.0.0.1"
  const port = Number(process.env.PLAYMIO_PORT || 3847)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PLAYMIO_PORT: ${process.env.PLAYMIO_PORT}`)
  }

  const dataDir = path.resolve(process.env.PLAYMIO_DATA_DIR || "./data")
  const coversDir = path.join(dataDir, "covers")
  const saveDir = path.resolve(process.env.PLAYMIO_SAVE_DIR || path.join(dataDir, "downloads"))
  const torrentCacheDir = path.resolve(process.env.PLAYMIO_TORRENT_CACHE_DIR || path.join(dataDir, "torrent-cache"))
  const staticDir = path.resolve(process.env.PLAYMIO_STATIC_DIR || path.join(import.meta.dirname, "../dist"))
  const musicDirs = parseMusicDirs(process.env.PLAYMIO_MUSIC_DIRS)
  const password = process.env.PLAYMIO_PASSWORD?.trim() || ""
  const sessionSecret = password ? await loadOrCreateSessionSecret(dataDir, process.env.PLAYMIO_SESSION_SECRET) : ""
  const transcodeMaxMbRaw = process.env.PLAYMIO_TRANSCODE_MAX_MB
  const transcodeMaxBytes = transcodeMaxMbRaw !== undefined && Number.isFinite(Number(transcodeMaxMbRaw))
    ? Math.max(0, Number(transcodeMaxMbRaw)) * 1024 * 1024
    : DEFAULT_MAX_CACHE_BYTES
  const transcodeCacheDir = path.resolve(process.env.PLAYMIO_TRANSCODE_CACHE_DIR || path.join(dataDir, "transcode-cache"))
  const transcoder = transcodeMaxBytes > 0 ? new TranscodeCache({ cacheDir: transcodeCacheDir, maxBytes: transcodeMaxBytes }) : undefined

  const library = new LocalLibrary(path.join(dataDir, "library.json"), { coversDir, defaultSaveFolder: saveDir })
  await library.load()

  // Optional environment-based Discover bootstrap when library.json has no
  // indexer configured yet; users can also configure/edit it from the web UI.
  const envDiscoverUrl = process.env.PLAYMIO_DISCOVER_URL?.trim() || ""
  const envDiscoverKey = process.env.PLAYMIO_DISCOVER_API_KEY?.trim() || ""
  if (envDiscoverUrl && envDiscoverKey && !isDiscoverConfigured(library.preferences.discover)) {
    const provider = process.env.PLAYMIO_DISCOVER_PROVIDER?.trim().toLowerCase() === "torznab" ? "torznab" : "prowlarr"
    const seeded = cleanDiscoverSettings({
      provider,
      url: envDiscoverUrl,
      apiKey: envDiscoverKey,
      categories: process.env.PLAYMIO_DISCOVER_CATEGORIES?.trim() || "3000",
      noticeAccepted: library.preferences.discover.noticeAccepted,
    })
    if (isDiscoverConfigured(seeded)) await library.patchPreferences({ discover: seeded })
  }

  const lives = new LiveStreams()
  const torrents = new TorrentEngine({
    cachePath: torrentCacheDir,
    allowUrl: (url) => isIndexerUrl(library.preferences.discover, url),
  })
  // Stream-only posture (ADR 2): nothing from a previous session is ever seeded again.
  await torrents.resetCache().catch(() => {})

  let playmioRef: ReturnType<typeof createPlaymioServer> | undefined
  const resolveYouTube = createYouTubeResolver({
    getTrack: (id) => library.tracks.get(id),
    resolve: (url) => resolveStream(url, COMPATIBLE_STREAM_FORMAT),
    onLiveChange: (id, isLive) => {
      if (!playmioRef) return
      void playmioRef.enqueue(async () => {
        if (await library.setLive(id, isLive)) playmioRef?.broadcast("library:tracks", library.snapshot().tracks)
      }).catch(() => {})
    },
  })

  const playmio = createPlaymioServer({
    library,
    coversDir,
    staticDir,
    password,
    sessionSecret,
    transcoder,
    youtube: { resolve: resolveYouTube, lives },
    discover: { torrents, allowSettings: true },
  })
  playmioRef = playmio

  const warmMobileTracks = (tracks: ReturnType<typeof library.snapshot>["tracks"], limit = 20) => {
    if (!transcoder) return
    const ordered = [...tracks]
      .filter((track) => track.source !== "youtube" && !track.missing)
      .sort((a, b) => (a.discNo ?? 1) - (b.discNo ?? 1) || (a.trackNo ?? 0) - (b.trackNo ?? 0) || a.path.localeCompare(b.path))
    for (const track of ordered.slice(0, limit)) {
      transcoder.warmFile({
        id: track.id,
        filePath: track.path,
        size: track.size,
        modifiedAt: track.modifiedAt,
        duration: track.duration,
        quality: "mobile",
      })
    }
  }

  torrents.onProgress = (snapshot) => playmio.broadcast("torrent:progress", snapshot)
  torrents.onSaved = ({ name, paths, failed, cancelled }) => {
    const summary = { name, saved: paths.length, failed, cancelled }
    void playmio.enqueue(async () => {
      const result = paths.length ? await library.addFiles(paths) : null
      if (result) {
        playmio.broadcast("library:tracks", result.tracks)
        const importedIds = new Set(result.imported)
        warmMobileTracks(result.tracks.filter((track) => importedIds.has(track.id)), 50)
      }
      playmio.broadcast("torrent:saved", { ...summary, result })
    }).catch((error: unknown) => {
      playmio.broadcast("torrent:saved", { ...summary, result: null, error: error instanceof Error ? error.message : String(error) })
    })
  }

  // Index configured music directories on startup and keep them watched.
  for (const dir of musicDirs) {
    await playmio.enqueue(() => library.addFolder(dir))
  }
  // Pre-warm the most recently added local tracks in the background so mobile
  // playback of FLAC/lossless albums starts immediately instead of waiting for ffmpeg.
  warmMobileTracks(
    [...library.snapshot().tracks].sort((a, b) => (b.addedAt ?? 0) - (a.addedAt ?? 0)).slice(0, 20),
    20,
  )

  const watchers = new FolderWatchers({
    onChange: (_folder, scopes) => {
      void playmio.enqueue(async () => {
        const result = await library.reconcile(scopes)
        if (!result.changed) return
        if (Object.keys(result.moved).length) playmio.broadcast("library:moved", result.moved)
        playmio.broadcast("library:tracks", library.snapshot().tracks)
      }).catch((error: unknown) => {
        console.error(`[${new Date().toISOString()}] Folder reconciliation failed:`, error instanceof Error ? error.stack || error.message : String(error))
      })
    },
  })
  watchers.sync(library.snapshot().watchedFolders)

  await new Promise<void>((resolve, reject) => {
    playmio.server.once("error", reject)
    playmio.server.listen(port, host, () => resolve())
  })

  console.log(`Playmio server listening on http://${host}:${port}`)
  console.log(`Data directory: ${dataDir}`)
  console.log(`Save directory: ${saveDir}`)
  console.log(`Watched folders: ${library.snapshot().watchedFolders.join(", ") || "(none)"}`)
  console.log(`Authentication: ${password ? "enabled" : "disabled"}`)
  console.log(`Discover: ${isDiscoverConfigured(library.preferences.discover) ? library.preferences.discover.provider : "not configured"}`)

  let closing = false
  const shutdown = () => {
    if (closing) return
    closing = true
    lives.stopAll()
    transcoder?.stopAll()
    watchers.close()
    void playmio.close()
      .catch(() => {})
      .then(() => torrents.destroy())
      .catch(() => {})
      .then(() => playmio.enqueue(() => {}))
      .catch(() => {})
      .then(() => library.writes)
      .catch(() => {})
      .finally(() => process.exit(0))
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
}

void main().catch((error) => {
  console.error(error)
  process.exit(1)
})
