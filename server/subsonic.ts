import { createHash, randomUUID, timingSafeEqual } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import path from "node:path"
import type { AudioQuality, TagEdit, Track } from "../shared/types.ts"
import { contentTypes } from "../electron/audio.ts"
import type { LocalLibrary } from "../electron/library.ts"
import { verifyPassword } from "./auth.ts"

const API_VERSION = "1.16.1"
const SERVER_TYPE = "playmio"
const SERVER_VERSION = "0.4.0"
const MAX_FORM_BYTES = 256 * 1024

export type SubsonicMediaHandlers = {
  serveTrack: (req: IncomingMessage, res: ServerResponse, id: string, quality: AudioQuality, headOnly: boolean) => Promise<void>
  serveYouTube: (req: IncomingMessage, res: ServerResponse, id: string, quality: AudioQuality, headOnly: boolean) => Promise<void>
  serveLive: (req: IncomingMessage, res: ServerResponse, id: string, headOnly: boolean) => Promise<void>
  serveCover: (res: ServerResponse, name: string, headOnly: boolean) => Promise<void>
  prefetchTrack?: (id: string, quality: AudioQuality) => void
}

export type SubsonicContext = {
  library: LocalLibrary
  password: string
  enqueue: <T>(action: () => T | Promise<T>) => Promise<T>
  onPreferencesSaved: () => void
  media: SubsonicMediaHandlers
}

type EffectiveTrack = Track & {
  effectiveArtist: string
  effectiveAlbum: string
  artistId: string
  albumId: string
}

type IndexedAlbum = {
  id: string
  name: string
  artist: string
  artistId: string
  year?: number
  genre?: string
  coverArt?: string
  created: string
  duration: number
  songs: EffectiveTrack[]
}

type IndexedArtist = {
  id: string
  name: string
  coverArt?: string
  albums: IndexedAlbum[]
}

function normalize(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase()
}

function shortHash(prefix: string, input: string): string {
  return `${prefix}-${createHash("sha256").update(input).digest("hex").slice(0, 16)}`
}

function applyEdit(track: Track, edit?: TagEdit): Track {
  if (!edit) return track
  const merged: Track = { ...track }
  for (const field of ["artist", "albumArtist", "album", "genre"] as const) {
    if (edit[field] !== undefined) merged[field] = edit[field] || undefined
  }
  if (edit.year !== undefined) merged.year = edit.year || undefined
  return merged
}

function buildCatalog(library: LocalLibrary) {
  const snapshot = library.snapshot()
  const likedSet = new Set(snapshot.liked)
  const tracks: EffectiveTrack[] = []
  const trackById = new Map<string, EffectiveTrack>()
  const albumsMap = new Map<string, IndexedAlbum>()
  const artistsMap = new Map<string, IndexedArtist>()
  const coverById = new Map<string, string>()

  for (const raw of snapshot.tracks) {
    if (raw.missing) continue
    const track = applyEdit(raw, snapshot.tagEdits[raw.id])
    const artistName = track.albumArtist || track.artist || (track.source === "youtube" ? track.folder : "") || "Artista desconhecido"
    const albumName = track.album || (track.source === "youtube" ? "YouTube" : (track.folder.split(/[\\/]/).filter(Boolean).pop() || "Singles"))
    const artistId = shortHash("art", normalize(artistName))
    const albumId = shortHash("alb", `${normalize(albumName)}\u0000${normalize(artistName)}`)

    const effective: EffectiveTrack = {
      ...track,
      effectiveArtist: track.artist || artistName,
      effectiveAlbum: albumName,
      artistId,
      albumId,
    }
    tracks.push(effective)
    trackById.set(effective.id, effective)
    if (effective.cover) coverById.set(effective.cover, effective.cover)

    let artist = artistsMap.get(artistId)
    if (!artist) {
      artist = { id: artistId, name: artistName, albums: [] }
      artistsMap.set(artistId, artist)
    }
    if (!artist.coverArt && effective.cover) artist.coverArt = effective.cover

    let album = albumsMap.get(albumId)
    if (!album) {
      album = {
        id: albumId,
        name: albumName,
        artist: artistName,
        artistId,
        year: effective.year,
        genre: effective.genre,
        coverArt: effective.cover,
        created: new Date(effective.addedAt || 0).toISOString(),
        duration: 0,
        songs: [],
      }
      albumsMap.set(albumId, album)
      artist.albums.push(album)
    }
    if (!album.coverArt && effective.cover) album.coverArt = effective.cover
    if (!album.year && effective.year) album.year = effective.year
    if (!album.genre && effective.genre) album.genre = effective.genre
    album.duration += Math.round(effective.duration ?? 0)
    album.songs.push(effective)
  }

  for (const album of albumsMap.values()) {
    album.songs.sort((a, b) => (a.discNo ?? 0) - (b.discNo ?? 0) || (a.trackNo ?? 0) - (b.trackNo ?? 0) || a.title.localeCompare(b.title, "pt-BR", { numeric: true }))
    if (album.coverArt) coverById.set(album.id, album.coverArt)
  }
  for (const artist of artistsMap.values()) {
    artist.albums.sort((a, b) => (a.year ?? 9999) - (b.year ?? 9999) || a.name.localeCompare(b.name, "pt-BR"))
    if (artist.coverArt) coverById.set(artist.id, artist.coverArt)
  }

  return { snapshot, likedSet, tracks, trackById, albumsMap, artistsMap, coverById }
}

function formatSong(track: EffectiveTrack, likedSet: Set<string>): Record<string, unknown> {
  const ext = track.source === "youtube" ? ".m4a" : path.extname(track.path).toLowerCase()
  const suffix = ext ? ext.slice(1) : "m4a"
  const contentType = contentTypes[ext] || "audio/mp4"
  const duration = Math.max(0, Math.round(track.duration ?? 0))
  const bitRate = track.size && duration > 0 ? Math.round((track.size * 8) / duration / 1000) : undefined
  const song: Record<string, unknown> = {
    id: track.id,
    parent: track.albumId,
    isDir: false,
    title: track.title,
    album: track.effectiveAlbum,
    artist: track.effectiveArtist,
    artistId: track.artistId,
    albumId: track.albumId,
    type: "music",
    isVideo: false,
    duration,
    suffix,
    contentType,
    path: `${track.effectiveArtist}/${track.effectiveAlbum}/${track.title}.${suffix}`,
    created: new Date(track.addedAt || 0).toISOString(),
  }
  if (track.trackNo !== undefined) song.track = track.trackNo
  if (track.discNo !== undefined) song.discNumber = track.discNo
  if (track.year !== undefined) song.year = track.year
  if (track.genre) song.genre = track.genre
  if (track.cover) song.coverArt = track.cover
  if (track.size !== undefined) song.size = track.size
  if (bitRate !== undefined) song.bitRate = bitRate
  if (likedSet.has(track.id)) song.starred = new Date(track.addedAt || Date.now()).toISOString()
  return song
}

function formatAlbumSummary(album: IndexedAlbum, includeSongs = false, likedSet = new Set<string>()): Record<string, unknown> {
  const result: Record<string, unknown> = {
    id: album.id,
    name: album.name,
    artist: album.artist,
    artistId: album.artistId,
    songCount: album.songs.length,
    duration: album.duration,
    created: album.created,
  }
  if (album.coverArt) result.coverArt = album.coverArt
  if (album.year !== undefined) result.year = album.year
  if (album.genre) result.genre = album.genre
  if (includeSongs) result.song = album.songs.map((song) => formatSong(song, likedSet))
  return result
}

function formatArtistSummary(artist: IndexedArtist, includeAlbums = false): Record<string, unknown> {
  const result: Record<string, unknown> = {
    id: artist.id,
    name: artist.name,
    albumCount: artist.albums.length,
  }
  if (artist.coverArt) result.coverArt = artist.coverArt
  if (includeAlbums) result.album = artist.albums.map((album) => formatAlbumSummary(album))
  return result
}

export function verifySubsonicAuth(params: URLSearchParams, password: string): boolean {
  if (!password) return true
  const token = params.get("t")
  const salt = params.get("s")
  if (token && salt) {
    const expected = createHash("md5").update(`${password}${salt}`, "utf8").digest("hex")
    const a = Buffer.from(token.trim().toLowerCase(), "utf8")
    const b = Buffer.from(expected, "utf8")
    return a.length === b.length && timingSafeEqual(a, b)
  }
  const rawPass = params.get("p")
  if (rawPass !== null) {
    let candidate = rawPass
    if (rawPass.startsWith("enc:")) {
      const hex = rawPass.slice(4)
      if (!/^[a-f0-9]+$/i.test(hex) || hex.length % 2 !== 0) return false
      candidate = Buffer.from(hex, "hex").toString("utf8")
    }
    return verifyPassword(candidate, password)
  }
  return false
}

export function subsonicQuality(maxBitRateParam: string | null, formatParam: string | null): AudioQuality {
  if (formatParam === "raw") return "original"
  const maxBitRate = Number(maxBitRateParam)
  if (Number.isFinite(maxBitRate) && maxBitRate > 0) {
    if (maxBitRate <= 144) return "mobile"
    if (maxBitRate <= 256) return "high"
  }
  return "original"
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
}

function objectToXml(tag: string, value: unknown): string {
  if (value === null || value === undefined) return ""
  if (typeof value !== "object") return `<${tag}>${escapeXml(String(value))}</${tag}>`
  const attrs: string[] = []
  const children: string[] = []
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (item === null || item === undefined) continue
    if (Array.isArray(item)) {
      for (const entry of item) children.push(objectToXml(key, entry))
    } else if (typeof item === "object") {
      children.push(objectToXml(key, item))
    } else if (key === "value" && tag === "genre") {
      children.push(escapeXml(String(item)))
    } else {
      attrs.push(`${key}="${escapeXml(String(item))}"`)
    }
  }
  const attrStr = attrs.length ? ` ${attrs.join(" ")}` : ""
  if (!children.length) return `<${tag}${attrStr}/>`
  return `<${tag}${attrStr}>${children.join("")}</${tag}>`
}

function sendSubsonic(res: ServerResponse, params: URLSearchParams, payload: Record<string, unknown>, ok = true) {
  const format = (params.get("f") || "xml").toLowerCase()
  const base: Record<string, unknown> = {
    status: ok ? "ok" : "failed",
    version: API_VERSION,
    type: SERVER_TYPE,
    serverVersion: SERVER_VERSION,
    openSubsonic: true,
    ...payload,
  }
  if (format === "json") {
    const body = Buffer.from(JSON.stringify({ "subsonic-response": base }), "utf8")
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Length": String(body.length), "Cache-Control": "no-store" })
    res.end(body)
    return
  }
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n${objectToXml("subsonic-response", { xmlns: "http://subsonic.org/restapi", ...base })}`
  const body = Buffer.from(xml, "utf8")
  res.writeHead(200, { "Content-Type": "application/xml; charset=utf-8", "Content-Length": String(body.length), "Cache-Control": "no-store" })
  res.end(body)
}

function sendError(res: ServerResponse, params: URLSearchParams, code: number, message: string) {
  sendSubsonic(res, params, { error: { code, message } }, false)
}

async function readParams(req: IncomingMessage, url: URL): Promise<URLSearchParams> {
  const params = new URLSearchParams(url.searchParams)
  if (req.method === "POST") {
    const type = String(req.headers["content-type"] || "").toLowerCase()
    if (type.includes("application/x-www-form-urlencoded")) {
      const chunks: Buffer[] = []
      let total = 0
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        total += buf.length
        if (total > MAX_FORM_BYTES) break
        chunks.push(buf)
      }
      const bodyParams = new URLSearchParams(Buffer.concat(chunks).toString("utf8"))
      for (const [k, v] of bodyParams.entries()) params.append(k, v)
    }
  }
  return params
}

function groupByInitial<T extends { name: string }>(items: T[]): { name: string; items: T[] }[] {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const first = normalize(item.name.trim()).charAt(0).toUpperCase()
    const key = /^[A-Z]$/.test(first) ? first : "#"
    let bucket = groups.get(key)
    if (!bucket) { bucket = []; groups.set(key, bucket) }
    bucket.push(item)
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === "#" ? 1 : b === "#" ? -1 : a.localeCompare(b)))
    .map(([name, bucket]) => ({ name, items: bucket.sort((a, b) => a.name.localeCompare(b.name, "pt-BR")) }))
}

export async function handleSubsonicRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: SubsonicContext,
): Promise<void> {
  const method = req.method || "GET"
  if (!["GET", "HEAD", "POST"].includes(method)) {
    res.writeHead(405)
    res.end()
    return
  }
  const rawAction = url.pathname.slice("/rest/".length).replace(/\.view$/i, "")
  const params = await readParams(req, url)

  if (!verifySubsonicAuth(params, ctx.password)) {
    sendError(res, params, 40, "Wrong username or password.")
    return
  }

  const headOnly = method === "HEAD"

  if (rawAction === "ping") {
    sendSubsonic(res, params, {})
    return
  }

  if (rawAction === "getLicense") {
    sendSubsonic(res, params, { license: { valid: true } })
    return
  }

  if (rawAction === "getOpenSubsonicExtensions") {
    sendSubsonic(res, params, { openSubsonicExtensions: [] })
    return
  }

  if (rawAction === "getMusicFolders") {
    sendSubsonic(res, params, { musicFolders: { musicFolder: [{ id: 1, name: "Playmio" }] } })
    return
  }

  if (rawAction === "getUser") {
    const username = params.get("username") || params.get("u") || "playmio"
    sendSubsonic(res, params, {
      user: {
        username,
        scrobblingEnabled: true,
        adminRole: false,
        settingsRole: false,
        downloadRole: true,
        uploadRole: false,
        playlistRole: true,
        coverArtRole: true,
        commentRole: false,
        podcastRole: false,
        streamRole: true,
        jukeboxRole: false,
        shareRole: false,
        folder: [1],
      },
    })
    return
  }

  const catalog = buildCatalog(ctx.library)

  if (rawAction === "getScanStatus") {
    sendSubsonic(res, params, { scanStatus: { scanning: false, count: catalog.tracks.length } })
    return
  }

  if (rawAction === "getGenres") {
    const counts = new Map<string, { songCount: number; albums: Set<string> }>()
    for (const track of catalog.tracks) {
      if (!track.genre) continue
      let entry = counts.get(track.genre)
      if (!entry) { entry = { songCount: 0, albums: new Set() }; counts.set(track.genre, entry) }
      entry.songCount++
      entry.albums.add(track.albumId)
    }
    const genres = [...counts.entries()]
      .sort(([a], [b]) => a.localeCompare(b, "pt-BR"))
      .map(([name, stats]) => ({ value: name, songCount: stats.songCount, albumCount: stats.albums.size }))
    sendSubsonic(res, params, { genres: { genre: genres } })
    return
  }

  if (rawAction === "getArtists" || rawAction === "getIndexes") {
    const grouped = groupByInitial([...catalog.artistsMap.values()])
    const index = grouped.map((group) => ({
      name: group.name,
      artist: group.items.map((artist) => formatArtistSummary(artist)),
    }))
    if (rawAction === "getIndexes") {
      sendSubsonic(res, params, { indexes: { lastModified: Date.now(), ignoredArticles: "The El La Los Las Le Les", index } })
    } else {
      sendSubsonic(res, params, { artists: { ignoredArticles: "The El La Los Las Le Les", index } })
    }
    return
  }

  if (rawAction === "getArtist") {
    const id = params.get("id") || ""
    const artist = catalog.artistsMap.get(id)
    if (!artist) { sendError(res, params, 70, "Artist not found."); return }
    sendSubsonic(res, params, { artist: formatArtistSummary(artist, true) })
    return
  }

  if (rawAction === "getAlbum") {
    const id = params.get("id") || ""
    const album = catalog.albumsMap.get(id)
    if (!album) { sendError(res, params, 70, "Album not found."); return }
    sendSubsonic(res, params, { album: formatAlbumSummary(album, true, catalog.likedSet) })
    return
  }

  if (rawAction === "getMusicDirectory") {
    const id = params.get("id") || ""
    const artist = catalog.artistsMap.get(id)
    if (artist) {
      sendSubsonic(res, params, {
        directory: {
          id: artist.id,
          name: artist.name,
          child: artist.albums.map((album) => ({
            id: album.id,
            parent: artist.id,
            isDir: true,
            title: album.name,
            album: album.name,
            artist: album.artist,
            year: album.year,
            genre: album.genre,
            coverArt: album.coverArt,
            created: album.created,
          })),
        },
      })
      return
    }
    const album = catalog.albumsMap.get(id)
    if (album) {
      sendSubsonic(res, params, {
        directory: {
          id: album.id,
          parent: album.artistId,
          name: album.name,
          child: album.songs.map((song) => formatSong(song, catalog.likedSet)),
        },
      })
      return
    }
    sendError(res, params, 70, "Directory not found.")
    return
  }

  if (rawAction === "getSong") {
    const id = params.get("id") || ""
    const track = catalog.trackById.get(id)
    if (!track) { sendError(res, params, 70, "Song not found."); return }
    sendSubsonic(res, params, { song: formatSong(track, catalog.likedSet) })
    return
  }

  if (rawAction === "getAlbumList" || rawAction === "getAlbumList2") {
    const type = params.get("type") || "alphabeticalByName"
    const size = Math.max(1, Math.min(500, Number(params.get("size")) || 20))
    const offset = Math.max(0, Number(params.get("offset")) || 0)
    let albums = [...catalog.albumsMap.values()]
    if (type === "alphabeticalByArtist") {
      albums.sort((a, b) => a.artist.localeCompare(b.artist, "pt-BR") || a.name.localeCompare(b.name, "pt-BR"))
    } else if (type === "newest") {
      albums.sort((a, b) => b.created.localeCompare(a.created))
    } else if (type === "recent") {
      const recentRank = new Map(catalog.snapshot.recent.map((id, i) => [id, i]))
      albums.sort((a, b) => {
        const ra = Math.min(...a.songs.map((s) => recentRank.get(s.id) ?? Number.MAX_SAFE_INTEGER))
        const rb = Math.min(...b.songs.map((s) => recentRank.get(s.id) ?? Number.MAX_SAFE_INTEGER))
        return ra - rb || a.name.localeCompare(b.name, "pt-BR")
      })
    } else if (type === "starred") {
      albums = albums.filter((album) => album.songs.some((song) => catalog.likedSet.has(song.id)))
    } else if (type === "random") {
      for (let i = albums.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        ;[albums[i], albums[j]] = [albums[j]!, albums[i]!]
      }
    } else if (type === "byGenre") {
      const genre = normalize(params.get("genre") || "")
      albums = albums.filter((album) => normalize(album.genre || "") === genre)
    } else {
      albums.sort((a, b) => a.name.localeCompare(b.name, "pt-BR"))
    }
    const page = albums.slice(offset, offset + size).map((album) => formatAlbumSummary(album))
    const key = rawAction === "getAlbumList2" ? "albumList2" : "albumList"
    sendSubsonic(res, params, { [key]: { album: page } })
    return
  }

  if (rawAction === "getRandomSongs") {
    const size = Math.max(1, Math.min(500, Number(params.get("size")) || 10))
    const genre = normalize(params.get("genre") || "")
    const pool = genre ? catalog.tracks.filter((t) => normalize(t.genre || "") === genre) : [...catalog.tracks]
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[pool[i], pool[j]] = [pool[j]!, pool[i]!]
    }
    sendSubsonic(res, params, { randomSongs: { song: pool.slice(0, size).map((song) => formatSong(song, catalog.likedSet)) } })
    return
  }

  if (rawAction === "getSongsByGenre") {
    const genre = normalize(params.get("genre") || "")
    const count = Math.max(1, Math.min(500, Number(params.get("count")) || 10))
    const offset = Math.max(0, Number(params.get("offset")) || 0)
    const songs = catalog.tracks.filter((t) => normalize(t.genre || "") === genre).slice(offset, offset + count)
    sendSubsonic(res, params, { songsByGenre: { song: songs.map((song) => formatSong(song, catalog.likedSet)) } })
    return
  }

  if (rawAction === "search2" || rawAction === "search3") {
    const query = normalize((params.get("query") || "").replace(/^"|"$/g, "").trim())
    const artistCount = Math.max(0, Math.min(500, Number(params.get("artistCount")) || 20))
    const artistOffset = Math.max(0, Number(params.get("artistOffset")) || 0)
    const albumCount = Math.max(0, Math.min(500, Number(params.get("albumCount")) || 20))
    const albumOffset = Math.max(0, Number(params.get("albumOffset")) || 0)
    const songCount = Math.max(0, Math.min(500, Number(params.get("songCount")) || 20))
    const songOffset = Math.max(0, Number(params.get("songOffset")) || 0)
    const matches = (value: string) => !query || normalize(value).includes(query)

    const artists = [...catalog.artistsMap.values()].filter((a) => matches(a.name)).slice(artistOffset, artistOffset + artistCount)
    const albums = [...catalog.albumsMap.values()].filter((a) => matches(`${a.name} ${a.artist}`)).slice(albumOffset, albumOffset + albumCount)
    const songs = catalog.tracks.filter((t) => matches(`${t.title} ${t.effectiveArtist} ${t.effectiveAlbum}`)).slice(songOffset, songOffset + songCount)

    const key = rawAction === "search3" ? "searchResult3" : "searchResult2"
    sendSubsonic(res, params, {
      [key]: {
        artist: artists.map((artist) => formatArtistSummary(artist)),
        album: albums.map((album) => formatAlbumSummary(album)),
        song: songs.map((song) => formatSong(song, catalog.likedSet)),
      },
    })
    return
  }

  if (rawAction === "getPlaylists") {
    const playlists = catalog.snapshot.playlists.map((playlist) => {
      const songs = playlist.trackIds.flatMap((id) => { const t = catalog.trackById.get(id); return t ? [t] : [] })
      const duration = songs.reduce((sum, s) => sum + Math.round(s.duration ?? 0), 0)
      const cover = songs.find((s) => s.cover)?.cover
      return {
        id: playlist.id,
        name: playlist.name,
        owner: "playmio",
        public: false,
        songCount: songs.length,
        duration,
        created: new Date().toISOString(),
        changed: new Date().toISOString(),
        ...(cover ? { coverArt: cover } : {}),
      }
    })
    sendSubsonic(res, params, { playlists: { playlist: playlists } })
    return
  }

  if (rawAction === "getPlaylist") {
    const id = params.get("id") || ""
    const playlist = catalog.snapshot.playlists.find((item) => item.id === id)
    if (!playlist) { sendError(res, params, 70, "Playlist not found."); return }
    const songs = playlist.trackIds.flatMap((trackId) => { const t = catalog.trackById.get(trackId); return t ? [t] : [] })
    const duration = songs.reduce((sum, s) => sum + Math.round(s.duration ?? 0), 0)
    const cover = songs.find((s) => s.cover)?.cover
    sendSubsonic(res, params, {
      playlist: {
        id: playlist.id,
        name: playlist.name,
        owner: "playmio",
        public: false,
        songCount: songs.length,
        duration,
        created: new Date().toISOString(),
        changed: new Date().toISOString(),
        ...(cover ? { coverArt: cover } : {}),
        entry: songs.map((song) => formatSong(song, catalog.likedSet)),
      },
    })
    return
  }

  if (rawAction === "createPlaylist") {
    const playlistId = params.get("playlistId") || ""
    const name = (params.get("name") || "").trim()
    const songIds = params.getAll("songId").filter((id) => catalog.trackById.has(id))
    if (!playlistId && !name) { sendError(res, params, 10, "Missing required parameter: name."); return }
    const createdId = await ctx.enqueue(async () => {
      const current = ctx.library.snapshot()
      const existing = playlistId ? current.playlists.find((p) => p.id === playlistId) : undefined
      const id = existing ? existing.id : randomUUID()
      const updated = existing
        ? current.playlists.map((p) => p.id === id ? { ...p, name: name || p.name, trackIds: songIds } : p)
        : [...current.playlists, { id, name, trackIds: songIds }]
      await ctx.library.savePreferences({ ...current, playlists: updated })
      ctx.onPreferencesSaved()
      return id
    })
    const refreshed = buildCatalog(ctx.library)
    const playlist = refreshed.snapshot.playlists.find((p) => p.id === createdId)!
    const songs = playlist.trackIds.flatMap((trackId) => { const t = refreshed.trackById.get(trackId); return t ? [t] : [] })
    sendSubsonic(res, params, {
      playlist: {
        id: playlist.id,
        name: playlist.name,
        owner: "playmio",
        public: false,
        songCount: songs.length,
        duration: songs.reduce((sum, s) => sum + Math.round(s.duration ?? 0), 0),
        entry: songs.map((song) => formatSong(song, refreshed.likedSet)),
      },
    })
    return
  }

  if (rawAction === "updatePlaylist") {
    const playlistId = params.get("playlistId") || ""
    if (!playlistId) { sendError(res, params, 10, "Missing required parameter: playlistId."); return }
    const found = await ctx.enqueue(async () => {
      const current = ctx.library.snapshot()
      const target = current.playlists.find((p) => p.id === playlistId)
      if (!target) return false
      const removeIndexes = new Set(params.getAll("songIndexToRemove").map(Number).filter(Number.isInteger))
      const kept = target.trackIds.filter((_, index) => !removeIndexes.has(index))
      const additions = params.getAll("songIdToAdd").filter((id) => ctx.library.tracks.has(id))
      const nextName = (params.get("name") || "").trim() || target.name
      const nextPlaylists = current.playlists.map((p) => p.id === playlistId ? { ...p, name: nextName, trackIds: [...kept, ...additions] } : p)
      await ctx.library.savePreferences({ ...current, playlists: nextPlaylists })
      ctx.onPreferencesSaved()
      return true
    })
    if (!found) { sendError(res, params, 70, "Playlist not found."); return }
    sendSubsonic(res, params, {})
    return
  }

  if (rawAction === "deletePlaylist") {
    const id = params.get("id") || ""
    if (!id) { sendError(res, params, 10, "Missing required parameter: id."); return }
    await ctx.enqueue(async () => {
      const current = ctx.library.snapshot()
      await ctx.library.savePreferences({ ...current, playlists: current.playlists.filter((p) => p.id !== id) })
      ctx.onPreferencesSaved()
    })
    sendSubsonic(res, params, {})
    return
  }

  if (rawAction === "getStarred" || rawAction === "getStarred2") {
    const starredSongs = catalog.snapshot.liked
      .flatMap((id) => { const t = catalog.trackById.get(id); return t ? [formatSong(t, catalog.likedSet)] : [] })
    const key = rawAction === "getStarred2" ? "starred2" : "starred"
    sendSubsonic(res, params, { [key]: { artist: [], album: [], song: starredSongs } })
    return
  }

  if (rawAction === "star" || rawAction === "unstar") {
    const ids = new Set<string>(params.getAll("id"))
    for (const albumId of params.getAll("albumId")) {
      const album = catalog.albumsMap.get(albumId)
      if (album) for (const song of album.songs) ids.add(song.id)
    }
    for (const artistId of params.getAll("artistId")) {
      const artist = catalog.artistsMap.get(artistId)
      if (artist) for (const album of artist.albums) for (const song of album.songs) ids.add(song.id)
    }
    await ctx.enqueue(async () => {
      const current = ctx.library.snapshot()
      const liked = rawAction === "star"
        ? [...new Set([...current.liked, ...ids])]
        : current.liked.filter((id) => !ids.has(id))
      await ctx.library.savePreferences({ ...current, liked })
      ctx.onPreferencesSaved()
    })
    sendSubsonic(res, params, {})
    return
  }

  if (rawAction === "scrobble") {
    const id = params.get("id") || ""
    const submission = params.get("submission") !== "false"
    if (submission && id && ctx.library.tracks.has(id)) {
      await ctx.enqueue(async () => {
        const current = ctx.library.snapshot()
        const recent = [id, ...current.recent.filter((item) => item !== id)].slice(0, 100)
        await ctx.library.savePreferences({ ...current, recent })
        ctx.onPreferencesSaved()
      })
    }
    sendSubsonic(res, params, {})
    return
  }

  if (rawAction === "getCoverArt") {
    const id = params.get("id") || ""
    const coverName = catalog.coverById.get(id)
      ?? catalog.trackById.get(id)?.cover
      ?? catalog.albumsMap.get(id)?.coverArt
      ?? catalog.artistsMap.get(id)?.coverArt
    if (!coverName) { res.writeHead(404); res.end(); return }
    await ctx.media.serveCover(res, coverName, headOnly)
    return
  }

  if (rawAction === "stream" || rawAction === "download") {
    const id = params.get("id") || ""
    const track = catalog.trackById.get(id)
    if (!track) { sendError(res, params, 70, "Song not found."); return }
    const quality: AudioQuality = rawAction === "download"
      ? "original"
      : subsonicQuality(params.get("maxBitRate"), params.get("format"))
    if (track.source === "youtube") {
      if (track.isLive) await ctx.media.serveLive(req, res, id, headOnly)
      else await ctx.media.serveYouTube(req, res, id, quality, headOnly)
      return
    }
    if (quality !== "original" && !headOnly && ctx.media.prefetchTrack) {
      const album = catalog.albumsMap.get(track.albumId)
      if (album) {
        const idx = album.songs.findIndex((song) => song.id === track.id)
        const nextSong = idx >= 0 ? album.songs[idx + 1] : undefined
        if (nextSong && nextSong.source !== "youtube") ctx.media.prefetchTrack(nextSong.id, quality)
      }
    }
    await ctx.media.serveTrack(req, res, id, quality, headOnly)
    return
  }

  sendError(res, params, 0, `Unsupported OpenSubsonic endpoint: ${rawAction}`)
}
