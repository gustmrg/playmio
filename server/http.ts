import fs from "node:fs/promises"
import http from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import path from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import type { ReadableStream as NodeReadableStream } from "node:stream/web"
import type { AudioQuality, DiscoverResult, DiscoverSettings, DiscoverTest, PreferencesUpdate, YouTubeResolved } from "../shared/types.ts"
import type { EventChannels } from "../shared/ipc.ts"
import { audioResponse, fileAudioResponse } from "../electron/audio.ts"
import { cleanDiscoverSettings, isDiscoverConfigured, searchDiscover, testDiscover } from "../electron/discover.ts"
import { coverResponse } from "../electron/metadata.ts"
import type { LocalLibrary } from "../electron/library.ts"
import { isPreferencesPatch, isWithin } from "../electron/library.ts"
import type { LiveStreams } from "../electron/live.ts"
import type { TorrentEngine } from "../electron/torrent.ts"
import { parseAudioQuality, type TranscodeCache } from "../electron/transcode.ts"
import { clearSessionCookie, createSessionCookie, isAuthenticated, verifyPassword } from "./auth.ts"
import { handleSubsonicRequest } from "./subsonic.ts"

const MAX_LOGIN_BYTES = 16 * 1024
const MAX_DISCOVER_BYTES = 64 * 1024
const MAX_PREFETCH_IDS = 4
const MAX_PREFERENCES_BYTES = 5 * 1024 * 1024

const STATIC_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".map": "application/json; charset=utf-8",
}

const NO_CACHE_FILES = new Set(["index.html", "sw.js", "manifest.webmanifest"])

export type ServerEvent = "library:tracks" | "library:moved" | "library:preferences" | "torrent:progress" | "torrent:saved"

export type RemoteYouTubeOptions = {
  resolve: (id: string, fresh?: boolean) => Promise<YouTubeResolved>
  lives?: LiveStreams
  fetch?: typeof fetch
}

export type RemoteDiscoverOptions = {
  torrents: TorrentEngine
  // Only headless servers allow HTTP clients to read/edit indexer settings
  // (including the API key); desktop's embedded remote server keeps them local.
  allowSettings?: boolean
  search?: (settings: DiscoverSettings, query: unknown) => Promise<{ results: DiscoverResult[] }>
  test?: (settings: DiscoverSettings) => Promise<DiscoverTest>
}

export type PlaymioServerOptions = {
  library: LocalLibrary
  coversDir: string
  staticDir?: string
  password?: string
  sessionSecret?: string
  heartbeatMs?: number
  transcoder?: TranscodeCache
  youtube?: RemoteYouTubeOptions
  discover?: RemoteDiscoverOptions
  // Lets Electron share its single serialized mutation queue with the embedded
  // HTTP server so remote preference edits never race with desktop IPC writes.
  enqueue?: <T>(action: () => T | Promise<T>) => Promise<T>
  // Called after an HTTP client changes preferences, so the host can update its
  // own window. SSE clients have already been notified.
  onPreferencesSaved?: (update: PreferencesUpdate) => void
}

export type PlaymioServer = {
  server: http.Server
  enqueue: <T>(action: () => T | Promise<T>) => Promise<T>
  broadcast: <E extends ServerEvent>(event: E, payload: EventChannels[E]) => void
  close: () => Promise<void>
}

function isSecureRequest(req: IncomingMessage): boolean {
  const forwarded = req.headers["x-forwarded-proto"]
  if (typeof forwarded === "string") return forwarded.split(",")[0].trim().toLowerCase() === "https"
  return Boolean((req.socket as { encrypted?: boolean }).encrypted)
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const data = Buffer.from(JSON.stringify(body), "utf8")
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(data.length),
    "Cache-Control": "no-store",
    ...headers,
  })
  res.end(data)
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > maxBytes) throw Object.assign(new Error("Payload too large"), { status: 413 })
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString("utf8")
  try {
    return JSON.parse(text)
  } catch {
    throw Object.assign(new Error("Invalid JSON"), { status: 400 })
  }
}

async function sendWebResponse(res: ServerResponse, response: Response, headOnly: boolean) {
  const headers: Record<string, string> = {}
  response.headers.forEach((value, key) => { headers[key] = value })
  res.writeHead(response.status, headers)
  if (headOnly || !response.body) {
    await response.body?.cancel().catch(() => {})
    res.end()
    return
  }
  const stream = Readable.fromWeb(response.body as unknown as NodeReadableStream)
  try {
    await pipeline(stream, res)
  } catch {
    // Client aborted mid-stream (common during audio seeking).
    stream.destroy()
  }
}

async function serveStatic(res: ServerResponse, staticDir: string, pathname: string, headOnly: boolean) {
  let decoded: string
  try { decoded = decodeURIComponent(pathname) } catch { res.writeHead(400); res.end(); return }
  const relative = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "")
  const resolvedRoot = path.resolve(staticDir)
  let target = path.resolve(resolvedRoot, relative)
  if (!isWithin(resolvedRoot, target, process.platform === "win32")) {
    res.writeHead(403)
    res.end()
    return
  }
  const sendFile = async (filePath: string) => {
    const data = await fs.readFile(filePath)
    const ext = path.extname(filePath).toLowerCase()
    const base = path.basename(filePath)
    const rel = path.relative(resolvedRoot, filePath).replace(/\\/g, "/")
    const cacheControl = NO_CACHE_FILES.has(base)
      ? "no-cache"
      : rel.startsWith("assets/")
        ? "public, max-age=31536000, immutable"
        : "public, max-age=3600"
    res.writeHead(200, {
      "Content-Type": STATIC_TYPES[ext] ?? "application/octet-stream",
      "Content-Length": String(data.length),
      "Cache-Control": cacheControl,
    })
    if (headOnly) res.end()
    else res.end(data)
  }
  try {
    const stat = await fs.stat(target)
    if (stat.isFile()) { await sendFile(target); return }
  } catch { /* fall through to SPA fallback if appropriate */ }
  // SPA fallback only for extensionless navigation routes, never missing assets.
  if (!path.extname(relative)) {
    target = path.join(resolvedRoot, "index.html")
    try { await sendFile(target); return } catch { /* not built yet */ }
  }
  res.writeHead(404)
  res.end()
}

export function createPlaymioServer(options: PlaymioServerOptions): PlaymioServer {
  const { library, coversDir, staticDir, heartbeatMs = 25_000, transcoder, youtube, discover, onPreferencesSaved } = options
  const password = options.password?.trim() || ""
  const sessionSecret = options.sessionSecret || ""
  const sseClients = new Set<ServerResponse>()
  let operations: Promise<unknown> = Promise.resolve()

  const enqueue = options.enqueue ?? (<T>(action: () => T | Promise<T>): Promise<T> => {
    const operation = operations.catch(() => {}).then(action)
    operations = operation
    return operation
  })

  const broadcast = <E extends ServerEvent>(event: E, payload: EventChannels[E]) => {
    const message = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
    for (const client of sseClients) {
      if (client.writableEnded || client.destroyed) { sseClients.delete(client); continue }
      client.write(message)
    }
  }

  const preferencesSaved = () => {
    const update = library.preferencesUpdate()
    broadcast("library:preferences", update)
    onPreferencesSaved?.(update)
  }

  // Keep SSE connections alive through proxies such as Tailscale Serve.
  const heartbeat = heartbeatMs > 0
    ? setInterval(() => {
      for (const client of sseClients) {
        if (client.writableEnded || client.destroyed) { sseClients.delete(client); continue }
        client.write(": keep-alive\n\n")
      }
    }, heartbeatMs)
    : undefined
  heartbeat?.unref()

  const authorized = (req: IncomingMessage) => !password || isAuthenticated(req.headers.cookie, sessionSecret)

  const serveTrack = async (req: IncomingMessage, res: ServerResponse, id: string, quality: AudioQuality, headOnly: boolean) => {
    const method = headOnly ? "HEAD" : "GET"
    const headers = new Headers()
    if (typeof req.headers.range === "string") headers.set("range", req.headers.range)
    const webReq = new Request(`http://track/${id}`, { method, headers })
    if (quality !== "original" && transcoder && /^[a-f0-9]{64}$/.test(id)) {
      const filePath = await library.resolveTrack(id).catch(() => null)
      if (filePath) {
        const meta = library.tracks.get(id)
        try {
          const result = await transcoder.resolveFile({
            id,
            filePath,
            size: meta?.size,
            modifiedAt: meta?.modifiedAt,
            duration: meta?.duration,
            quality,
          })
          const response = await fileAudioResponse(webReq, result.filePath, result.contentType)
          response.headers.set("X-Playmio-Transcode", result.transcoded ? "transcoded" : "bypassed")
          if (result.transcoded) response.headers.set("Cache-Control", "private, max-age=3600")
          await sendWebResponse(res, response, headOnly)
          return
        } catch (error) {
          // Fall back to the original file if ffmpeg is unavailable or fails
          // so playback still works on hosts without ffmpeg installed.
          console.error(`Transcode failed for ${id}:`, error instanceof Error ? error.message : String(error))
          const response = await fileAudioResponse(webReq, filePath)
          response.headers.set("X-Playmio-Transcode", "fallback")
          await sendWebResponse(res, response, headOnly)
          return
        }
      }
      if (!discover?.torrents) {
        res.writeHead(404)
        res.end()
        return
      }
    }
    const response = await audioResponse(webReq, library, discover?.torrents)
    await sendWebResponse(res, response, headOnly)
  }

  const serveLive = async (_req: IncomingMessage, res: ServerResponse, id: string, headOnly: boolean) => {
    if (!/^[a-f0-9]{64}$/.test(id)) { res.writeHead(403); res.end(); return }
    if (library.tracks.get(id)?.source !== "youtube") { res.writeHead(404); res.end(); return }
    if (!youtube?.lives) { sendJson(res, 503, { error: "Transmissões ao vivo do YouTube não estão habilitadas neste servidor." }); return }
    if (headOnly) {
      res.writeHead(200, { "Content-Type": "audio/aac", "Cache-Control": "no-store" })
      res.end()
      return
    }
    const controller = new AbortController()
    res.on("close", () => { if (!res.writableEnded) controller.abort() })
    const response = await youtube.lives.open((fresh) => youtube.resolve(id, fresh), controller.signal)
    await sendWebResponse(res, response, false)
  }

  const serveYouTube = async (req: IncomingMessage, res: ServerResponse, id: string, quality: AudioQuality, headOnly: boolean) => {
    const method = headOnly ? "HEAD" : "GET"
    if (!/^[a-f0-9]{64}$/.test(id)) { res.writeHead(403); res.end(); return }
    if (library.tracks.get(id)?.source !== "youtube") { res.writeHead(404); res.end(); return }
    if (!youtube) { sendJson(res, 503, { error: "Reprodução do YouTube não está habilitada neste servidor." }); return }
    const controller = new AbortController()
    res.on("close", () => { if (!res.writableEnded) controller.abort() })
    let resolved: YouTubeResolved
    try {
      resolved = await youtube.resolve(id, false)
    } catch (error) {
      sendJson(res, 502, { error: error instanceof Error ? error.message : "Não foi possível obter o áudio deste vídeo." })
      return
    }
    if (resolved.isLive) {
      await serveLive(req, res, id, headOnly)
      return
    }
    const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined
    const reqHeaders = new Headers()
    if (rangeHeader) reqHeaders.set("range", rangeHeader)
    const webReq = new Request(`http://track/${id}`, { method, headers: reqHeaders })
    if (quality !== "original" && transcoder) {
      const transcodeOnce = async (streamUrl: string) =>
        transcoder.resolveUrl({ key: `youtube:${id}`, url: streamUrl, quality })
      try {
        let result
        try {
          result = await transcodeOnce(resolved.url)
        } catch (firstError) {
          if ((firstError as NodeJS.ErrnoException | null)?.code === "ENOENT") throw firstError
          // A cached Googlevideo URL may have expired; re-resolve once before giving up.
          resolved = await youtube.resolve(id, true)
          result = await transcodeOnce(resolved.url)
        }
        const response = await fileAudioResponse(webReq, result.filePath, result.contentType)
        response.headers.set("X-Playmio-Transcode", "transcoded")
        await sendWebResponse(res, response, headOnly)
        return
      } catch (error) {
        console.error(`YouTube transcode failed for ${id}:`, error instanceof Error ? error.message : String(error))
        // Fall through to upstream proxy if ffmpeg is missing or failed.
      }
    }
    const fetchUpstream = youtube.fetch ?? fetch
    const proxyHeaders: Record<string, string> = {}
    if (rangeHeader) proxyHeaders.range = rangeHeader
    let upstream = await fetchUpstream(resolved.url, { method, headers: proxyHeaders, signal: controller.signal })
    if (upstream.status === 403 || upstream.status === 410) {
      await upstream.body?.cancel().catch(() => {})
      resolved = await youtube.resolve(id, true)
      upstream = await fetchUpstream(resolved.url, { method, headers: proxyHeaders, signal: controller.signal })
    }
    const outHeaders = new Headers({ "Cache-Control": "no-store" })
    for (const name of ["content-type", "content-length", "content-range", "accept-ranges"]) {
      const value = upstream.headers.get(name)
      if (value) outHeaders.set(name, value)
    }
    if (!outHeaders.has("content-type")) outHeaders.set("content-type", "audio/mp4")
    const proxied = new Response(headOnly ? null : upstream.body, { status: upstream.status, headers: outHeaders })
    await sendWebResponse(res, proxied, headOnly)
  }

  const prefetchTracks = async (ids: readonly unknown[], quality: AudioQuality): Promise<number> => {
    if (!transcoder || quality === "original") return 0
    let queued = 0
    const seen = new Set<string>()
    for (const raw of ids) {
      if (queued >= MAX_PREFETCH_IDS) break
      if (typeof raw !== "string" || !/^[a-f0-9]{64}$/.test(raw) || seen.has(raw)) continue
      seen.add(raw)
      const meta = library.tracks.get(raw)
      if (!meta || meta.source === "youtube" || meta.missing) continue
      const filePath = await library.resolveTrack(raw).catch(() => null)
      if (!filePath) continue
      transcoder.warmFile({
        id: raw,
        filePath,
        size: meta.size,
        modifiedAt: meta.modifiedAt,
        duration: meta.duration,
        quality,
      }, { front: true })
      queued++
    }
    return queued
  }

  const serveCover = async (res: ServerResponse, name: string, headOnly: boolean) => {
    const response = await coverResponse(new URL(`http://cover/${name}`), coversDir)
    await sendWebResponse(res, response, headOnly)
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    const method = req.method || "GET"
    const url = new URL(req.url || "/", "http://playmio.local")
    const { pathname } = url

    // OpenSubsonic REST API uses its own per-request token/password auth.
    if (pathname.startsWith("/rest/")) {
      await handleSubsonicRequest(req, res, url, {
        library,
        password,
        enqueue,
        onPreferencesSaved: preferencesSaved,
        media: { serveTrack, serveYouTube, serveLive, serveCover, prefetchTrack: (id, quality) => { void prefetchTracks([id], quality) } },
      })
      return
    }

    if (pathname === "/health" && (method === "GET" || method === "HEAD")) {
      if (method === "HEAD") { res.writeHead(200); res.end(); return }
      sendJson(res, 200, { ok: true })
      return
    }

    if (pathname === "/api/auth/status" && method === "GET") {
      sendJson(res, 200, { required: Boolean(password), authenticated: authorized(req) })
      return
    }

    if (pathname === "/api/auth/login" && method === "POST") {
      if (!password) { sendJson(res, 200, { ok: true }); return }
      const body = await readJsonBody(req, MAX_LOGIN_BYTES)
      const candidate = body && typeof body === "object" && typeof (body as { password?: unknown }).password === "string"
        ? (body as { password: string }).password
        : ""
      if (!verifyPassword(candidate, password)) {
        sendJson(res, 401, { error: "Senha incorreta." })
        return
      }
      sendJson(res, 200, { ok: true }, { "Set-Cookie": createSessionCookie(sessionSecret, isSecureRequest(req)) })
      return
    }

    if (pathname === "/api/auth/logout" && method === "POST") {
      sendJson(res, 200, { ok: true }, { "Set-Cookie": clearSessionCookie(isSecureRequest(req)) })
      return
    }

    const isApi = pathname.startsWith("/api/")
    const isMedia = pathname.startsWith("/media/")
    if ((isApi || isMedia) && !authorized(req)) {
      sendJson(res, 401, { error: "Autenticação necessária." })
      return
    }

    if (pathname === "/api/library" && method === "GET") {
      const snapshot = library.snapshot()
      sendJson(res, 200, discover?.allowSettings ? snapshot : { ...snapshot, discover: cleanDiscoverSettings({}) })
      return
    }

    if (pathname === "/api/discover/status" && method === "GET") {
      sendJson(res, 200, {
        enabled: Boolean(discover),
        allowSettings: Boolean(discover?.allowSettings),
        configured: discover ? isDiscoverConfigured(library.preferences.discover) : false,
        saveFolder: discover ? library.saveFolderPath() : "",
      })
      return
    }

    if (pathname.startsWith("/api/discover/") || pathname.startsWith("/api/torrent/")) {
      if (!discover) {
        sendJson(res, 503, { error: "O Descobrir não está habilitado neste servidor." })
        return
      }
      const runDiscoverAction = async (action: () => Promise<unknown> | unknown) => {
        try {
          sendJson(res, 200, await action())
        } catch (error) {
          const status = typeof error === "object" && error && "status" in error && typeof (error as { status: unknown }).status === "number"
            ? (error as { status: number }).status
            : 400
          sendJson(res, status, { error: error instanceof Error ? error.message : "Erro ao processar a solicitação." })
        }
      }

      if (pathname === "/api/discover/settings" && method === "PUT") {
        if (!discover.allowSettings) {
          sendJson(res, 403, { error: "As configurações do indexador só podem ser editadas no aplicativo desktop." })
          return
        }
        await runDiscoverAction(async () => {
          const body = await readJsonBody(req, MAX_DISCOVER_BYTES)
          if (!body || typeof body !== "object" || Array.isArray(body)) {
            throw Object.assign(new Error("Configurações do indexador inválidas."), { status: 400 })
          }
          const cleaned = cleanDiscoverSettings(body)
          const revision = await enqueue(async () => {
            const update = await library.patchPreferences({ discover: cleaned })
            return update.revision
          })
          return { settings: library.preferences.discover, revision }
        })
        return
      }

      if (pathname === "/api/discover/test" && method === "POST") {
        if (!discover.allowSettings) {
          sendJson(res, 403, { error: "As configurações do indexador só podem ser editadas no aplicativo desktop." })
          return
        }
        await runDiscoverAction(async () => {
          const body = await readJsonBody(req, MAX_DISCOVER_BYTES)
          const settings = body && typeof body === "object" && !Array.isArray(body)
            ? cleanDiscoverSettings(body)
            : library.preferences.discover
          return (discover.test ?? testDiscover)(settings)
        })
        return
      }

      if (pathname === "/api/discover/search" && method === "POST") {
        await runDiscoverAction(async () => {
          const body = await readJsonBody(req, MAX_DISCOVER_BYTES)
          const query = body && typeof body === "object" ? (body as { query?: unknown }).query : ""
          return (discover.search ?? searchDiscover)(library.preferences.discover, query)
        })
        return
      }

      if (pathname === "/api/torrent/expand" && method === "POST") {
        await runDiscoverAction(async () => {
          const body = await readJsonBody(req, MAX_DISCOVER_BYTES)
          const source = body && typeof body === "object" ? (body as { source?: unknown }).source : ""
          return discover.torrents.expand(source)
        })
        return
      }

      if (pathname === "/api/torrent/prepare" && method === "POST") {
        await runDiscoverAction(async () => {
          const body = await readJsonBody(req, MAX_DISCOVER_BYTES)
          const source = body && typeof body === "object" ? (body as { source?: unknown }).source : ""
          const fileIndex = body && typeof body === "object" ? Number((body as { fileIndex?: unknown }).fileIndex) : Number.NaN
          if (!Number.isInteger(fileIndex) || fileIndex < 0) {
            throw Object.assign(new Error("Índice de arquivo inválido."), { status: 400 })
          }
          const prepared = await discover.torrents.prepare(source, fileIndex)
          return { ...prepared, url: `./media/track/${prepared.id}` }
        })
        return
      }

      if (pathname === "/api/torrent/release" && method === "POST") {
        await runDiscoverAction(async () => {
          const body = await readJsonBody(req, MAX_DISCOVER_BYTES)
          const id = body && typeof body === "object" ? (body as { id?: unknown }).id : ""
          if (typeof id !== "string" || !id) {
            throw Object.assign(new Error("Faixa de torrent inválida."), { status: 400 })
          }
          discover.torrents.release(id)
          return { ok: true }
        })
        return
      }

      if (pathname === "/api/torrent/stop" && method === "POST") {
        await runDiscoverAction(async () => {
          const body = await readJsonBody(req, MAX_DISCOVER_BYTES)
          const infoHash = body && typeof body === "object" ? (body as { infoHash?: unknown }).infoHash : undefined
          const includeSaves = Boolean(body && typeof body === "object" && (body as { includeSaves?: unknown }).includeSaves === true)
          if (typeof infoHash === "string" && infoHash) discover.torrents.stop(infoHash)
          else await discover.torrents.stopAll({ includeSaves })
          return { ok: true }
        })
        return
      }

      if (pathname === "/api/torrent/save" && method === "POST") {
        await runDiscoverAction(async () => {
          const body = await readJsonBody(req, MAX_DISCOVER_BYTES)
          const source = body && typeof body === "object" ? (body as { source?: unknown }).source : ""
          const fileIndexes = body && typeof body === "object" ? (body as { fileIndexes?: unknown }).fileIndexes : []
          return discover.torrents.save(source, fileIndexes, library.saveFolderPath())
        })
        return
      }

      if (pathname === "/api/torrent/save-track" && method === "POST") {
        await runDiscoverAction(async () => {
          const body = await readJsonBody(req, MAX_DISCOVER_BYTES)
          const id = body && typeof body === "object" ? (body as { id?: unknown }).id : ""
          if (typeof id !== "string" || !id) {
            throw Object.assign(new Error("Faixa de torrent inválida."), { status: 400 })
          }
          return discover.torrents.saveTrack(id, library.saveFolderPath())
        })
        return
      }
    }

    if (pathname === "/api/preferences" && method === "PATCH") {
      const body = await readJsonBody(req, MAX_PREFERENCES_BYTES)
      if (!isPreferencesPatch(body)) {
        sendJson(res, 400, { error: "Preferências inválidas." })
        return
      }
      // Indexer settings are only edited in the desktop window.
      const { discover: _discover, ...patch } = body
      const broadcastsShared = Boolean(patch.liked || patch.recent || patch.playlists || patch.tagEdits)
      const revision = await enqueue(async () => {
        const update = await library.patchPreferences(patch)
        if (broadcastsShared) preferencesSaved()
        return update.revision
      })
      sendJson(res, 200, { revision })
      return
    }

    if (pathname === "/api/media/prefetch" && method === "POST") {
      const body = await readJsonBody(req, MAX_DISCOVER_BYTES)
      const ids = body && typeof body === "object" && Array.isArray((body as { ids?: unknown }).ids)
        ? (body as { ids: unknown[] }).ids
        : []
      const quality = parseAudioQuality(body && typeof body === "object" ? (body as { quality?: unknown }).quality : null)
      const queued = await prefetchTracks(ids, quality)
      sendJson(res, 202, { queued })
      return
    }

    if (pathname === "/api/events" && method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
      })
      res.write(": connected\n\n")
      sseClients.add(res)
      req.on("close", () => { sseClients.delete(res) })
      return
    }

    if (pathname.startsWith("/media/track/") && (method === "GET" || method === "HEAD")) {
      const id = pathname.slice("/media/track/".length)
      const quality = parseAudioQuality(url.searchParams.get("quality"))
      await serveTrack(req, res, id, quality, method === "HEAD")
      return
    }

    if (pathname.startsWith("/media/live/") && (method === "GET" || method === "HEAD")) {
      const id = pathname.slice("/media/live/".length)
      await serveLive(req, res, id, method === "HEAD")
      return
    }

    if (pathname.startsWith("/media/youtube/") && (method === "GET" || method === "HEAD")) {
      const id = pathname.slice("/media/youtube/".length)
      const quality = parseAudioQuality(url.searchParams.get("quality"))
      await serveYouTube(req, res, id, quality, method === "HEAD")
      return
    }

    if (pathname.startsWith("/media/cover/") && (method === "GET" || method === "HEAD")) {
      const name = pathname.slice("/media/cover/".length)
      await serveCover(res, name, method === "HEAD")
      return
    }

    if (isApi || isMedia) {
      sendJson(res, 404, { error: "Recurso não encontrado." })
      return
    }

    if (staticDir && (method === "GET" || method === "HEAD")) {
      await serveStatic(res, staticDir, pathname, method === "HEAD")
      return
    }

    res.writeHead(404)
    res.end()
  }

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((error: unknown) => {
      const status = typeof error === "object" && error && "status" in error && typeof (error as { status: unknown }).status === "number"
        ? (error as { status: number }).status
        : 500
      if (status >= 500) {
        // Strip query parameters so Subsonic auth tokens/passwords never reach logs.
        const pathname = (req.url || "/").split("?")[0]
        console.error(`[${new Date().toISOString()}] ${req.method ?? "GET"} ${pathname} -> ${status}:`, error instanceof Error ? error.stack || error.message : String(error))
      }
      if (res.headersSent) { res.end(); return }
      sendJson(res, status, { error: status === 500 ? "Erro interno do servidor." : (error as Error).message })
    })
  })

  const close = async () => {
    if (heartbeat) clearInterval(heartbeat)
    for (const client of sseClients) client.end()
    sseClients.clear()
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }

  return { server, enqueue, broadcast, close }
}
