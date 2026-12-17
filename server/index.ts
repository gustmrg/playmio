import path from "node:path"
import { LocalLibrary } from "../electron/library.ts"
import { FolderWatchers } from "../electron/folders.ts"
import { LiveStreams } from "../electron/live.ts"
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

  const library = new LocalLibrary(path.join(dataDir, "library.json"), { coversDir })
  await library.load()

  const lives = new LiveStreams()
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
  })
  playmioRef = playmio

  // Index configured music directories on startup and keep them watched.
  for (const dir of musicDirs) {
    await playmio.enqueue(() => library.addFolder(dir))
  }

  const watchers = new FolderWatchers({
    onChange: (_folder, scopes) => {
      void playmio.enqueue(async () => {
        const result = await library.reconcile(scopes)
        if (!result.changed) return
        if (Object.keys(result.moved).length) playmio.broadcast("library:moved", result.moved)
        playmio.broadcast("library:tracks", library.snapshot().tracks)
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
  console.log(`Watched folders: ${library.snapshot().watchedFolders.join(", ") || "(none)"}`)
  console.log(`Authentication: ${password ? "enabled" : "disabled"}`)

  let closing = false
  const shutdown = () => {
    if (closing) return
    closing = true
    lives.stopAll()
    transcoder?.stopAll()
    watchers.close()
    void playmio.close().finally(() => process.exit(0))
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
}

void main().catch((error) => {
  console.error(error)
  process.exit(1)
})
