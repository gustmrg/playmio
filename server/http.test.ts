import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import type { Library } from "../shared/types.ts"
import { LocalLibrary } from "../electron/library.ts"
import { createPlaymioServer } from "./http.ts"
import { loadOrCreateSessionSecret, verifySessionToken, signSession } from "./auth.ts"

async function makeFixture(options: { password?: string; withStatic?: boolean } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "playmio-server-test-"))
  const musicDir = path.join(root, "music")
  const dataDir = path.join(root, "data")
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

  const library = new LocalLibrary(path.join(dataDir, "library.json"), { coversDir })
  await library.load()
  const imported = await library.addFolder(musicDir)
  const track = imported.tracks[0]
  assert.ok(track, "expected synthetic track to be imported")

  const sessionSecret = options.password ? await loadOrCreateSessionSecret(dataDir) : ""
  const playmio = createPlaymioServer({
    library,
    coversDir,
    staticDir,
    password: options.password,
    sessionSecret,
    heartbeatMs: 0,
  })
  await new Promise<void>((resolve) => playmio.server.listen(0, "127.0.0.1", () => resolve()))
  const address = playmio.server.address()
  assert.ok(address && typeof address === "object")
  const baseUrl = `http://127.0.0.1:${address.port}`

  const cleanup = async () => {
    await playmio.close()
    await fs.rm(root, { recursive: true, force: true })
  }

  return { root, dataDir, baseUrl, track, audioBytes, coverName, coverBytes, playmio, library, cleanup }
}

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
    const nextPrefs = {
      liked: [fx.track.id],
      recent: [fx.track.id],
      playlists: [{ id: "pl-1", name: "Academia", trackIds: [fx.track.id] }],
      volume: 0.85,
      viewMode: "grid",
      discover: lib.discover,
      tagEdits: {},
    }
    const saveRes = await fetch(`${fx.baseUrl}/api/preferences`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(nextPrefs),
    })
    assert.equal(saveRes.status, 204)

    const libAfter = await (await fetch(`${fx.baseUrl}/api/library`)).json() as Library
    assert.deepEqual(libAfter.liked, [fx.track.id])
    assert.equal(libAfter.playlists[0].name, "Academia")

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
