import test from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import { PassThrough, Readable } from "node:stream"
import type { ChildProcess } from "node:child_process"
import type { Instance as WebTorrentClient } from "webtorrent"
import type { DiscoverSettings, Library, PreferencesPatch, PreferencesUpdate, TorrentSaved } from "../shared/types.ts"
import { diffPreferences } from "../shared/preferences.ts"
import { LocalLibrary } from "../electron/library.ts"
import { TranscodeCache } from "../electron/transcode.ts"
import { LiveStreams, type Spawn } from "../electron/live.ts"
import { TorrentEngine } from "../electron/torrent.ts"
import { createPlaymioServer, type RemoteDiscoverOptions, type RemoteYouTubeOptions } from "./http.ts"
import { loadOrCreateSessionSecret, verifySessionToken, signSession } from "./auth.ts"

async function makeFixture(options: {
  password?: string
  withStatic?: boolean
  transcoder?: (dataDir: string) => TranscodeCache
  youtube?: RemoteYouTubeOptions
  discover?: (dataDir: string) => RemoteDiscoverOptions
} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "playmio-server-test-"))
  const musicDir = path.join(root, "music")
  const dataDir = path.join(root, "data")
  const saveDir = path.join(dataDir, "downloads")
  const coversDir = path.join(dataDir, "covers")
  const staticDir = options.withStatic ? path.join(root, "dist") : undefined
  await fs.mkdir(musicDir, { recursive: true })
  await fs.mkdir(coversDir, { recursive: true })

  // Synthetic audio bytes (WAV header + deterministic payload) so byte-range
  // streaming is tested without touching real audio files.
  const audioBytes = Buffer.from("RIFF0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ")
  const audioFile = path.join(musicDir, "track.wav")
  await fs.writeFile(audioFile, audioBytes)

  const coverHash = createHash("sha256").update("fake-cover").digest("hex")
  const coverName = `${coverHash}.png`
  const coverBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  await fs.writeFile(path.join(coversDir, coverName), coverBytes)

  if (staticDir) {
    await fs.mkdir(path.join(staticDir, "assets"), { recursive: true })
    await fs.writeFile(path.join(staticDir, "index.html"), "<!doctype html><title>Playmio</title>")
    await fs.writeFile(path.join(staticDir, "assets", "app.js"), "console.log('ok')")
  }

  const library = new LocalLibrary(path.join(dataDir, "library.json"), { coversDir, defaultSaveFolder: saveDir })
  await library.load()
  const imported = await library.addFolder(musicDir)
  const track = imported.tracks[0]
  assert.ok(track, "expected synthetic track to be imported")

  const sessionSecret = options.password ? await loadOrCreateSessionSecret(dataDir) : ""
  const transcoder = options.transcoder?.(dataDir)
  const discover = options.discover?.(dataDir)
  const playmio = createPlaymioServer({
    library,
    coversDir,
    staticDir,
    password: options.password,
    sessionSecret,
    heartbeatMs: 0,
    transcoder,
    youtube: options.youtube,
    discover,
  })
  await new Promise<void>((resolve) => playmio.server.listen(0, "127.0.0.1", () => resolve()))
  const address = playmio.server.address()
  assert.ok(address && typeof address === "object")
  const baseUrl = `http://127.0.0.1:${address.port}`

  const cleanup = async () => {
    await playmio.close()
    await discover?.torrents.destroy()
    await fs.rm(root, { recursive: true, force: true })
  }

  return { root, dataDir, saveDir, baseUrl, track, audioBytes, coverName, coverBytes, playmio, library, discover, cleanup }
}

const patchPreferences = (baseUrl: string, patch: unknown) => fetch(`${baseUrl}/api/preferences`, {
  method: "PATCH",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(patch),
})

test("serves health, library, preferences, byte-range audio, and covers", async () => {
  const fx = await makeFixture({ withStatic: true })
  try {
    const health = await fetch(`${fx.baseUrl}/health`)
    assert.equal(health.status, 200)
    assert.deepEqual(await health.json(), { ok: true })

    const authStatus = await fetch(`${fx.baseUrl}/api/auth/status`)
    assert.deepEqual(await authStatus.json(), { required: false, authenticated: true })

    const libRes = await fetch(`${fx.baseUrl}/api/library`)
    assert.equal(libRes.status, 200)
    const lib = await libRes.json() as Library
    assert.equal(lib.tracks.length, 1)
    assert.equal(lib.tracks[0].id, fx.track.id)

    // Save preferences and verify persistence.
    const saveRes = await patchPreferences(fx.baseUrl, diffPreferences(lib, {
      ...lib,
      liked: [fx.track.id],
      recent: [fx.track.id],
      playlists: [{ id: "pl-1", name: "Academia", trackIds: [fx.track.id] }],
      volume: 0.85,
      viewMode: "grid",
    }))
    assert.equal(saveRes.status, 200)

    const libAfter = await (await fetch(`${fx.baseUrl}/api/library`)).json() as Library
    assert.deepEqual(libAfter.liked, [fx.track.id])
    assert.equal(libAfter.playlists[0].name, "Academia")
    assert.equal(libAfter.volume, 0.85)
    assert.equal((await saveRes.json() as { revision: number }).revision, libAfter.revision)

    // Full track response.
    const full = await fetch(`${fx.baseUrl}/media/track/${fx.track.id}`)
    assert.equal(full.status, 200)
    assert.equal(full.headers.get("accept-ranges"), "bytes")
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), fx.audioBytes)

    // Partial byte-range response.
    const partial = await fetch(`${fx.baseUrl}/media/track/${fx.track.id}`, { headers: { Range: "bytes=4-13" } })
    assert.equal(partial.status, 206)
    assert.equal(partial.headers.get("content-range"), `bytes 4-13/${fx.audioBytes.length}`)
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()), fx.audioBytes.subarray(4, 14))

    // Out-of-bounds range.
    const invalidRange = await fetch(`${fx.baseUrl}/media/track/${fx.track.id}`, { headers: { Range: "bytes=9999-" } })
    assert.equal(invalidRange.status, 416)

    // Cover serving.
    const cover = await fetch(`${fx.baseUrl}/media/cover/${fx.coverName}`)
    assert.equal(cover.status, 200)
    assert.equal(cover.headers.get("content-type"), "image/png")
    assert.deepEqual(Buffer.from(await cover.arrayBuffer()), fx.coverBytes)

    // Static assets, SPA fallback, and traversal protection.
    const index = await fetch(`${fx.baseUrl}/albums`)
    assert.equal(index.status, 200)
    assert.match(await index.text(), /Playmio/)

    const asset = await fetch(`${fx.baseUrl}/assets/app.js`)
    assert.equal(asset.status, 200)
    assert.match(asset.headers.get("cache-control") ?? "", /immutable/)

    const traversal = await fetch(`${fx.baseUrl}/..%2Fdata%2Flibrary.json`)
    assert.equal(traversal.status, 403)
  } finally {
    await fx.cleanup()
  }
})

test("enforces session cookie authentication when password is set", async () => {
  const fx = await makeFixture({ password: "gym-secret-password" })
  try {
    // Health stays public for Docker HEALTHCHECK.
    assert.equal((await fetch(`${fx.baseUrl}/health`)).status, 200)

    const statusBefore = await (await fetch(`${fx.baseUrl}/api/auth/status`)).json()
    assert.deepEqual(statusBefore, { required: true, authenticated: false })

    // Protected endpoints reject unauthenticated requests.
    assert.equal((await fetch(`${fx.baseUrl}/api/library`)).status, 401)
    assert.equal((await fetch(`${fx.baseUrl}/media/track/${fx.track.id}`)).status, 401)
    assert.equal((await fetch(`${fx.baseUrl}/media/cover/${fx.coverName}`)).status, 401)

    // Wrong password returns 401.
    const badLogin = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "wrong" }),
    })
    assert.equal(badLogin.status, 401)

    // Correct password sets HttpOnly session cookie.
    const goodLogin = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-Proto": "https" },
      body: JSON.stringify({ password: "gym-secret-password" }),
    })
    assert.equal(goodLogin.status, 200)
    const setCookie = goodLogin.headers.get("set-cookie") ?? ""
    assert.match(setCookie, /playmio_session=/)
    assert.match(setCookie, /HttpOnly/)
    assert.match(setCookie, /Secure/)
    const cookiePair = setCookie.split(";")[0]

    // Cookie unlocks API and media endpoints.
    assert.equal((await fetch(`${fx.baseUrl}/api/library`, { headers: { Cookie: cookiePair } })).status, 200)
    assert.equal((await fetch(`${fx.baseUrl}/media/track/${fx.track.id}`, { headers: { Cookie: cookiePair } })).status, 200)

    // Session secret persists across reloads in dataDir.
    const reloadedSecret = await loadOrCreateSessionSecret(fx.dataDir)
    assert.ok(reloadedSecret.length >= 32)
    assert.equal(verifySessionToken(signSession(reloadedSecret, Date.now() - 1000), reloadedSecret), false)
  } finally {
    await fx.cleanup()
  }
})

test("streams SSE library updates to connected clients", async () => {
  const fx = await makeFixture()
  const controller = new AbortController()
  try {
    const res = await fetch(`${fx.baseUrl}/api/events`, { signal: controller.signal })
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/)

    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    const first = await reader.read()
    assert.match(decoder.decode(first.value), /: connected/)

    fx.playmio.broadcast("library:tracks", [fx.track])
    const eventChunk = await reader.read()
    const text = decoder.decode(eventChunk.value)
    assert.match(text, /event: library:tracks/)
    assert.match(text, new RegExp(fx.track.id))
  } finally {
    controller.abort()
    await fx.cleanup()
  }
})

test("transcodes /media/track/:id on demand with full byte-range support and falls back when ffmpeg is missing", async () => {
  const transcodedBytes = Buffer.from("ftypM4A-transcoded-payload-for-ios-streaming")
  let spawns = 0
  const okSpawn: Spawn = (_cmd, args) => {
    spawns++
    const out = args[args.length - 1]!
    const child = Object.assign(new EventEmitter(), { stderr: new PassThrough(), exitCode: null as number | null, signalCode: null, kill: () => true })
    setImmediate(() => {
      void fs.writeFile(out, transcodedBytes).then(() => {
        child.exitCode = 0
        child.emit("close", 0, null)
      })
    })
    return child as unknown as ChildProcess
  }

  const fx = await makeFixture({
    transcoder: (dataDir) => new TranscodeCache({ cacheDir: path.join(dataDir, "transcode"), spawn: okSpawn }),
  })
  try {
    const res = await fetch(`${fx.baseUrl}/media/track/${fx.track.id}?quality=mobile`)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("content-type"), "audio/mp4")
    assert.equal(res.headers.get("accept-ranges"), "bytes")
    assert.equal(res.headers.get("x-playmio-transcode"), "transcoded")
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), transcodedBytes)
    assert.equal(spawns, 1)

    // Subsequent byte-range probe (like iOS Safari's bytes=0-1) hits cache without spawning ffmpeg again.
    const probe = await fetch(`${fx.baseUrl}/media/track/${fx.track.id}?quality=mobile`, { headers: { Range: "bytes=0-7" } })
    assert.equal(probe.status, 206)
    assert.equal(probe.headers.get("content-range"), `bytes 0-7/${transcodedBytes.length}`)
    assert.deepEqual(Buffer.from(await probe.arrayBuffer()), transcodedBytes.subarray(0, 8))
    assert.equal(spawns, 1)
  } finally {
    await fx.cleanup()
  }

  // When ffmpeg is unavailable, /media/track/:id falls back to the original audio.
  const missingSpawn: Spawn = () => {
    const child = Object.assign(new EventEmitter(), { stderr: new PassThrough(), exitCode: null, signalCode: null, kill: () => true })
    setImmediate(() => child.emit("error", Object.assign(new Error("spawn ffmpeg ENOENT"), { code: "ENOENT" })))
    return child as unknown as ChildProcess
  }
  const fxFallback = await makeFixture({
    transcoder: (dataDir) => new TranscodeCache({ cacheDir: path.join(dataDir, "transcode"), spawn: missingSpawn }),
  })
  try {
    const res = await fetch(`${fxFallback.baseUrl}/media/track/${fxFallback.track.id}?quality=mobile`)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("x-playmio-transcode"), "fallback")
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), fxFallback.audioBytes)
  } finally {
    await fxFallback.cleanup()
  }
})

test("streams YouTube VOD via /media/youtube/:id with proxy, 403 refresh, and mobile transcoding", async () => {
  const vodPayload = Buffer.from("0123456789abcdefYOUTUBE-VOD-AUDIO")
  const transcodedPayload = Buffer.from("ftypM4A-youtube-mobile-128k")
  const resolveCalls: boolean[] = []
  let upstreamAttempts = 0

  const fakeFetch: typeof fetch = async (input, init) => {
    upstreamAttempts++
    const url = String(input)
    // First attempt simulates an expired Googlevideo URL (403); retry succeeds.
    if (url.endsWith("/expired")) return new Response("forbidden", { status: 403 })
    const range = new Headers(init?.headers).get("range")
    if (range === "bytes=0-9") {
      return new Response(vodPayload.subarray(0, 10), {
        status: 206,
        headers: {
          "content-type": "audio/mp4",
          "content-length": "10",
          "content-range": `bytes 0-9/${vodPayload.length}`,
          "accept-ranges": "bytes",
        },
      })
    }
    return new Response(vodPayload, {
      status: 200,
      headers: { "content-type": "audio/mp4", "content-length": String(vodPayload.length), "accept-ranges": "bytes" },
    })
  }

  let ffmpegSpawns = 0
  const fakeFfmpeg: Spawn = (_cmd, args) => {
    ffmpegSpawns++
    const out = args[args.length - 1]!
    const child = Object.assign(new EventEmitter(), { stderr: new PassThrough(), exitCode: null as number | null, signalCode: null, kill: () => true })
    setImmediate(() => {
      void fs.writeFile(out, transcodedPayload).then(() => {
        child.exitCode = 0
        child.emit("close", 0, null)
      })
    })
    return child as unknown as ChildProcess
  }

  const fx = await makeFixture({
    transcoder: (dataDir) => new TranscodeCache({ cacheDir: path.join(dataDir, "transcode"), spawn: fakeFfmpeg }),
    youtube: {
      resolve: async (_id, fresh) => {
        resolveCalls.push(Boolean(fresh))
        return { url: fresh ? "https://googlevideo.example/fresh" : "https://googlevideo.example/expired", isLive: false }
      },
      fetch: fakeFetch,
    },
  })
  try {
    const added = await fx.library.addVideos([{ url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", title: "YT Song", channel: "Channel", isLive: false }])
    const ytId = added.imported[0]!

    // Original quality proxies upstream, refreshes once on 403, and forwards Range.
    const ranged = await fetch(`${fx.baseUrl}/media/youtube/${ytId}`, { headers: { Range: "bytes=0-9" } })
    assert.equal(ranged.status, 206)
    assert.equal(ranged.headers.get("content-range"), `bytes 0-9/${vodPayload.length}`)
    assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), vodPayload.subarray(0, 10))
    assert.deepEqual(resolveCalls, [false, true])
    assert.equal(upstreamAttempts, 2)

    // Mobile quality transcodes into the LRU cache with full byte-range support.
    const mobile = await fetch(`${fx.baseUrl}/media/youtube/${ytId}?quality=mobile`, { headers: { Range: "bytes=0-6" } })
    assert.equal(mobile.status, 206)
    assert.equal(mobile.headers.get("content-type"), "audio/mp4")
    assert.equal(mobile.headers.get("x-playmio-transcode"), "transcoded")
    assert.deepEqual(Buffer.from(await mobile.arrayBuffer()), transcodedPayload.subarray(0, 7))
    assert.equal(ffmpegSpawns, 1)

    // Local track id rejected on /media/youtube/.
    assert.equal((await fetch(`${fx.baseUrl}/media/youtube/${fx.track.id}`)).status, 404)
  } finally {
    await fx.cleanup()
  }
})

test("streams YouTube lives via /media/live/:id and kills ffmpeg when client disconnects", async () => {
  let killed: NodeJS.Signals | null = null
  const fakeLiveSpawn: Spawn = () => {
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const child = Object.assign(new EventEmitter(), {
      stdout,
      stderr,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: (signal: NodeJS.Signals = "SIGTERM") => {
        killed = signal
        child.signalCode = signal
        setImmediate(() => child.emit("close", null, signal))
        return true
      },
    })
    setImmediate(() => stdout.write("ADTS-LIVE-CHUNK"))
    return child as unknown as ChildProcess
  }
  const lives = new LiveStreams({ spawn: fakeLiveSpawn, retryDelayMs: 1, maxAttempts: 1, firstByteTimeoutMs: 2000 })
  const fx = await makeFixture({
    youtube: {
      resolve: async () => ({ url: "https://manifest.example/live.m3u8", isLive: true }),
      lives,
    },
  })
  const controller = new AbortController()
  try {
    const added = await fx.library.addVideos([{ url: "https://www.youtube.com/watch?v=jfKfPfyJRdk", title: "Lofi Live", channel: "Lofi", isLive: true }])
    const liveId = added.imported[0]!

    const res = await fetch(`${fx.baseUrl}/media/live/${liveId}`, { signal: controller.signal })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("content-type"), "audio/aac")
    const reader = res.body!.getReader()
    const chunk = await reader.read()
    assert.equal(new TextDecoder().decode(chunk.value), "ADTS-LIVE-CHUNK")
    controller.abort()
    // Wait briefly for socket close propagation to stop ffmpeg.
    for (let i = 0; i < 20 && !killed; i++) await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(killed, "SIGKILL")
  } finally {
    lives.stopAll()
    await fx.cleanup()
  }
})

// Collects the preference updates pushed over SSE until the reader is closed.
async function openPreferenceEvents(baseUrl: string) {
  const controller = new AbortController()
  const res = await fetch(`${baseUrl}/api/events`, { signal: controller.signal })
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  const next = async (): Promise<{ raw: string; update: PreferencesUpdate }> => {
    for (;;) {
      const end = buffer.indexOf("\n\n")
      if (end >= 0) {
        const message = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        if (!message.startsWith("event: library:preferences\n")) continue
        const raw = message.slice(message.indexOf("data: ") + 6)
        return { raw, update: JSON.parse(raw) as PreferencesUpdate }
      }
      const { value, done } = await reader.read()
      if (done) throw new Error("SSE stream ended")
      buffer += decoder.decode(value, { stream: true })
    }
  }
  return { next, close: () => controller.abort() }
}

test("a stale client keeps playlists, favorites, and tag edits saved by other clients", async () => {
  const fx = await makeFixture()
  try {
    const { id } = fx.track
    const stale = await (await fetch(`${fx.baseUrl}/api/library`)).json() as Library
    await fetch(`${fx.baseUrl}/rest/createPlaylist.view?u=x&p=x&f=json&name=Academia&songId=${id}`)
    await fetch(`${fx.baseUrl}/rest/star.view?u=x&p=x&f=json&id=${id}`)
    await fx.library.savePreferences({ ...fx.library.preferences, tagEdits: { [id]: { album: "Editado" } } })

    const res = await patchPreferences(fx.baseUrl, diffPreferences(stale, { ...stale, recent: [id] }))
    assert.equal(res.status, 200)

    const after = await (await fetch(`${fx.baseUrl}/api/library`)).json() as Library
    assert.deepEqual(after.recent, [id])
    assert.deepEqual(after.playlists.map((playlist) => playlist.name), ["Academia"])
    assert.deepEqual(after.liked, [id])
    assert.deepEqual(after.tagEdits, { [id]: { album: "Editado" } })
  } finally {
    await fx.cleanup()
  }
})

test("a deleted playlist stays deleted when a stale client saves", async () => {
  const fx = await makeFixture()
  try {
    const { id } = fx.track
    await patchPreferences(fx.baseUrl, { playlists: { set: [{ id: "p1", name: "Um", trackIds: [id] }, { id: "p2", name: "Dois", trackIds: [] }], remove: [] } })
    const stale = await (await fetch(`${fx.baseUrl}/api/library`)).json() as Library
    await fetch(`${fx.baseUrl}/rest/deletePlaylist.view?u=x&p=x&f=json&id=p1`)

    await patchPreferences(fx.baseUrl, diffPreferences(stale, { ...stale, liked: [id], playlists: stale.playlists.map((item) => item.id === "p2" ? { ...item, trackIds: [id] } : item) }))
    assert.deepEqual(fx.library.preferences.playlists, [{ id: "p2", name: "Dois", trackIds: [id] }])
    assert.deepEqual(fx.library.preferences.liked, [id])

    // The deletions are on disk too.
    const reloaded = new LocalLibrary(path.join(fx.dataDir, "library.json"))
    await reloaded.load()
    assert.deepEqual(reloaded.preferences.playlists.map((playlist) => playlist.id), ["p2"])
  } finally {
    await fx.cleanup()
  }
})

test("pushes PWA and Subsonic preference changes over SSE, once and without device or indexer settings", async () => {
  const fx = await makeFixture()
  const events = await openPreferenceEvents(fx.baseUrl)
  try {
    const { id } = fx.track
    await fx.library.savePreferences({ ...fx.library.preferences, discover: { provider: "torznab", url: "http://indexer.test", apiKey: "secret-key", categories: "3000" } })

    const saved = await (await patchPreferences(fx.baseUrl, { liked: { add: [id], remove: [] }, volume: 0.1 })).json() as { revision: number }
    const first = await events.next()
    assert.deepEqual(first.update, { liked: [id], recent: [], playlists: [], tagEdits: {}, revision: saved.revision })
    assert.ok(!first.raw.includes("secret-key"))

    // Device-local-only changes persist without broadcasting a redundant SSE event.
    const viewSaved = await patchPreferences(fx.baseUrl, { viewMode: "grid" })
    assert.equal(viewSaved.status, 200)
    assert.equal(fx.library.preferences.viewMode, "grid")

    // The next event is the Subsonic change, so neither the first save nor the viewMode toggle emitted an extra SSE event.
    await fetch(`${fx.baseUrl}/rest/createPlaylist.view?u=x&p=x&f=json&name=Academia&songId=${id}`)
    const second = await events.next()
    assert.deepEqual(second.update.playlists.map(({ name, trackIds }) => ({ name, trackIds })), [{ name: "Academia", trackIds: [id] }])
    assert.ok(second.update.revision > first.update.revision)

    await fetch(`${fx.baseUrl}/rest/scrobble.view?u=x&p=x&f=json&id=${id}`)
    assert.deepEqual((await events.next()).update.recent, [id])
    await fetch(`${fx.baseUrl}/rest/unstar.view?u=x&p=x&f=json&id=${id}`)
    assert.deepEqual((await events.next()).update.liked, [])
    const [playlist] = second.update.playlists
    await fetch(`${fx.baseUrl}/rest/updatePlaylist.view?u=x&p=x&f=json&playlistId=${playlist.id}&name=Treino`)
    assert.equal((await events.next()).update.playlists[0].name, "Treino")
    await fetch(`${fx.baseUrl}/rest/deletePlaylist.view?u=x&p=x&f=json&id=${playlist.id}`)
    assert.deepEqual((await events.next()).update.playlists, [])
  } finally {
    events.close()
    await fx.cleanup()
  }
})

test("rejects malformed patches and full documents, and cleans the rest", async () => {
  const fx = await makeFixture()
  try {
    const { id } = fx.track
    await patchPreferences(fx.baseUrl, { liked: { add: [id], remove: [] }, playlists: { set: [{ id: "p1", name: "Um", trackIds: [id] }], remove: [] } })
    const before = structuredClone(fx.library.preferences)
    const full = await (await fetch(`${fx.baseUrl}/api/library`)).json() as Library

    // An open tab with the previous version fails to save.
    const oldTab = await fetch(`${fx.baseUrl}/api/preferences`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...full, playlists: [] }) })
    assert.equal(oldTab.status, 404)
    const malformed: unknown[] = [
      full, null, [], "x",
      { liked: [id] },
      { liked: { add: [id] } },
      { recent: [1] },
      { playlists: { set: [{ id: "p1", name: " ", trackIds: [] }], remove: [] } },
      { playlists: { set: [{ id: "p1", name: "Um" }], remove: [] } },
      { tagEdits: { set: { [id]: null }, remove: [] } },
      { volume: "alto" },
      { viewMode: "mosaic" },
    ]
    for (const body of malformed) assert.equal((await patchPreferences(fx.baseUrl, body)).status, 400, JSON.stringify(body))
    assert.deepEqual(fx.library.preferences, before)

    // Unknown tracks are dropped, values bounded, and indexer settings ignored.
    const cleaned = await patchPreferences(fx.baseUrl, {
      liked: { add: ["unknown"], remove: [] },
      tagEdits: { set: { unknown: { album: "x" }, [id]: { album: "Editado", extra: 1 } }, remove: [] },
      volume: 7,
      discover: { provider: "torznab", url: "http://evil.test", apiKey: "stolen" } satisfies Partial<PreferencesPatch["discover"]>,
    })
    assert.equal(cleaned.status, 200)
    assert.deepEqual(fx.library.preferences, { ...before, tagEdits: { [id]: { album: "Editado" } }, volume: 1 })
  } finally {
    await fx.cleanup()
  }
})

function makeFakeWebTorrentClient(files: { name: string; path: string; data: Buffer }[], infoHash = "0123456789abcdef0123456789abcdef01234567"): WebTorrentClient {
  const client = Object.assign(new EventEmitter(), {
    add(_source: unknown, _opts: unknown, cb?: (torrent: unknown) => void) {
      const torrentFiles = files.map((spec) => Object.assign(new EventEmitter(), {
        name: spec.name,
        path: spec.path,
        length: spec.data.length,
        downloaded: spec.data.length,
        done: true,
        select() {},
        createReadStream(range?: { start?: number; end?: number }) {
          const start = range?.start ?? 0
          const end = range?.end !== undefined ? range.end + 1 : spec.data.length
          return Readable.from([spec.data.subarray(start, end)])
        },
      }))
      const torrent = Object.assign(new EventEmitter(), {
        infoHash,
        name: "Album Test",
        progress: 1,
        numPeers: 3,
        downloadSpeed: 1024,
        destroyed: false,
        files: torrentFiles,
        destroy(done?: () => void) {
          this.destroyed = true
          done?.()
        },
      })
      queueMicrotask(() => cb?.(torrent))
      return torrent
    },
    destroy(cb?: () => void) { cb?.() },
  })
  return client as unknown as WebTorrentClient
}

test("hides discover credentials and disables discover routes when discover is not configured", async () => {
  const fx = await makeFixture()
  try {
    await fx.library.savePreferences({
      ...fx.library.preferences,
      discover: { provider: "prowlarr", url: "http://prowlarr.local:9696", apiKey: "desktop-secret", categories: "3000", profiles: {}, noticeAccepted: true },
    })
    const status = await (await fetch(`${fx.baseUrl}/api/discover/status`)).json()
    assert.deepEqual(status, { enabled: false, allowSettings: false, configured: false, saveFolder: "" })

    const lib = await (await fetch(`${fx.baseUrl}/api/library`)).json() as Library
    assert.equal(lib.discover.apiKey, "")
    assert.equal(lib.discover.url, "")

    const search = await fetch(`${fx.baseUrl}/api/discover/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "miles" }),
    })
    assert.equal(search.status, 503)
  } finally {
    await fx.cleanup()
  }
})

test("headless discover supports settings, search, byte-range torrent streaming, and saving to library", async () => {
  const torrentBytes = Buffer.from("ID3-SYNTHETIC-TORRENT-AUDIO-BYTES-0123456789abcdef")
  const magnet = "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Album+Test"
  const fakeClient = makeFakeWebTorrentClient([
    { name: "01 - Track.mp3", path: "Album Test/01 - Track.mp3", data: torrentBytes },
    { name: "cover.jpg", path: "Album Test/cover.jpg", data: Buffer.from("img") },
  ])
  const fx = await makeFixture({
    transcoder: (dataDir) => new TranscodeCache({ cacheDir: path.join(dataDir, "transcode-cache") }),
    discover: (dataDir) => {
      const torrents = new TorrentEngine({
        cachePath: path.join(dataDir, "torrent-cache"),
        createClient: async () => fakeClient,
      })
      return {
        torrents,
        allowSettings: true,
        test: async (settings: DiscoverSettings) => ({ ok: true, hint: `Prowlarr @ ${settings.url}` }),
        search: async (_settings, query) => ({
          results: [{
            title: `Artist - ${String(query)} [MP3]`,
            artist: "Artist",
            album: String(query),
            year: "2026",
            format: "MP3",
            display: `Artist — ${String(query)}`,
            size: torrentBytes.length,
            seeders: 12,
            indexer: "TestIndexer",
            publishedAt: "2026-01-01",
            source: magnet,
          }],
        }),
      }
    },
  })
  const savedEvents: TorrentSaved[] = []
  let resolveSaved!: () => void
  const savedDone = new Promise<void>((resolve) => { resolveSaved = resolve })
  fx.discover!.torrents.onSaved = ({ name, paths, failed, cancelled }) => {
    const summary = { name, saved: paths.length, failed, cancelled }
    void fx.playmio.enqueue(async () => {
      const result = paths.length ? await fx.library.addFiles(paths) : null
      if (result) fx.playmio.broadcast("library:tracks", result.tracks)
      const outcome: TorrentSaved = { ...summary, result }
      savedEvents.push(outcome)
      fx.playmio.broadcast("torrent:saved", outcome)
      resolveSaved()
    })
  }

  try {
    const initialStatus = await (await fetch(`${fx.baseUrl}/api/discover/status`)).json()
    assert.deepEqual(initialStatus, { enabled: true, allowSettings: true, configured: false, saveFolder: fx.saveDir })

    const testRes = await fetch(`${fx.baseUrl}/api/discover/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "prowlarr", url: "http://127.0.0.1:9696", apiKey: "k1", categories: "3000" }),
    })
    assert.equal(testRes.status, 200)
    assert.deepEqual(await testRes.json(), { ok: true, hint: "Prowlarr @ http://127.0.0.1:9696/" })

    const saveSettingsRes = await fetch(`${fx.baseUrl}/api/discover/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "prowlarr", url: "http://127.0.0.1:9696", apiKey: "k1", categories: "3000", noticeAccepted: true }),
    })
    assert.equal(saveSettingsRes.status, 200)
    const savedSettings = await saveSettingsRes.json() as { settings: DiscoverSettings; revision: number }
    assert.equal(savedSettings.settings.provider, "prowlarr")
    assert.equal(savedSettings.settings.apiKey, "k1")
    assert.equal(savedSettings.settings.noticeAccepted, true)

    const configuredStatus = await (await fetch(`${fx.baseUrl}/api/discover/status`)).json() as { configured: boolean }
    assert.equal(configuredStatus.configured, true)

    const searchRes = await fetch(`${fx.baseUrl}/api/discover/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "Daft Punk" }),
    })
    assert.equal(searchRes.status, 200)
    const { results } = await searchRes.json() as { results: { source: string }[] }
    assert.equal(results.length, 1)
    assert.equal(results[0].source, magnet)

    const expandRes = await fetch(`${fx.baseUrl}/api/torrent/expand`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: magnet }),
    })
    assert.equal(expandRes.status, 200)
    const expanded = await expandRes.json() as { infoHash: string; files: { index: number; isAudio: boolean }[] }
    assert.equal(expanded.files.filter((f) => f.isAudio).length, 1)

    const prepRes = await fetch(`${fx.baseUrl}/api/torrent/prepare`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: magnet, fileIndex: 0 }),
    })
    assert.equal(prepRes.status, 200)
    const prepared = await prepRes.json() as { id: string; url: string }
    assert.equal(prepared.url, `./media/track/${prepared.id}`)

    // Byte-range streaming works for virtual torrent tracks, even when a mobile
    // client appends ?quality=mobile and a transcoder is configured.
    const rangeRes = await fetch(`${fx.baseUrl}/media/track/${prepared.id}?quality=mobile`, {
      headers: { Range: "bytes=0-9" },
    })
    assert.equal(rangeRes.status, 206)
    assert.equal(rangeRes.headers.get("content-type"), "audio/mpeg")
    assert.equal(Buffer.from(await rangeRes.arrayBuffer()).toString("utf8"), torrentBytes.subarray(0, 10).toString("utf8"))

    // Saving copies the torrent file into saveFolder and imports it into the library.
    const saveRes = await fetch(`${fx.baseUrl}/api/torrent/save`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: magnet, fileIndexes: [0] }),
    })
    assert.equal(saveRes.status, 200)
    await savedDone
    assert.equal(savedEvents.length, 1)
    assert.equal(savedEvents[0].saved, 1)
    assert.equal(fx.library.tracks.size, 2)

    const releaseRes = await fetch(`${fx.baseUrl}/api/torrent/release`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: prepared.id }),
    })
    assert.equal(releaseRes.status, 200)

    const stopRes = await fetch(`${fx.baseUrl}/api/torrent/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ includeSaves: true }),
    })
    assert.equal(stopRes.status, 200)
    assert.equal(fx.discover!.torrents.torrents.size, 0)
  } finally {
    await fx.cleanup()
  }
})

test("blocks discover endpoints without auth and blocks settings edits when allowSettings is false", async () => {
  const fx = await makeFixture({
    password: "secret",
    discover: (dataDir) => ({
      torrents: new TorrentEngine({ cachePath: path.join(dataDir, "torrent-cache") }),
      allowSettings: false,
    }),
  })
  try {
    assert.equal((await fetch(`${fx.baseUrl}/api/discover/status`)).status, 401)
    assert.equal((await fetch(`${fx.baseUrl}/api/discover/search`, { method: "POST", body: JSON.stringify({ query: "x" }) })).status, 401)

    const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "secret" }),
    })
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!

    const editRes = await fetch(`${fx.baseUrl}/api/discover/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ provider: "prowlarr", url: "http://evil", apiKey: "x" }),
    })
    assert.equal(editRes.status, 403)
  } finally {
    await fx.cleanup()
  }
})

test("POST /api/media/prefetch warms transcoded tracks in the background and sets private cache headers", async () => {
  let spawnCount = 0
  let resolveDone!: () => void
  const done = new Promise<void>((resolve) => { resolveDone = resolve })
  const fakeTranscodedBytes = Buffer.from("ftypM4A-PREFETCHED-TRANSCODED-AUDIO")
  const fakeSpawn: Spawn = (_cmd, args) => {
    spawnCount++
    const output = args[args.length - 1]!
    const child = Object.assign(new EventEmitter(), {
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill() { return true },
    })
    setImmediate(() => {
      void fs.writeFile(output, fakeTranscodedBytes).then(() => {
        child.exitCode = 0
        child.emit("close", 0, null)
        resolveDone()
      })
    })
    return child as unknown as ChildProcess
  }
  const fx = await makeFixture({
    transcoder: (dataDir) => new TranscodeCache({ cacheDir: path.join(dataDir, "transcode-cache"), spawn: fakeSpawn }),
  })
  try {
    const res = await fetch(`${fx.baseUrl}/api/media/prefetch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: [fx.track.id, "invalid"], quality: "mobile" }),
    })
    assert.equal(res.status, 202)
    assert.deepEqual(await res.json(), { queued: 1 })
    await done

    // Subsequent playback hits the warmed cache without spawning ffmpeg again.
    const media = await fetch(`${fx.baseUrl}/media/track/${fx.track.id}?quality=mobile`, {
      headers: { Range: "bytes=0-15" },
    })
    assert.equal(media.status, 206)
    assert.equal(media.headers.get("x-playmio-transcode"), "transcoded")
    assert.equal(media.headers.get("cache-control"), "private, max-age=3600")
    assert.equal(spawnCount, 1)
  } finally {
    await fx.cleanup()
  }
})
