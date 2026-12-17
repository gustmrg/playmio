import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import type { ChildProcess } from "node:child_process"
import { LocalLibrary } from "../electron/library.ts"
import { TranscodeCache } from "../electron/transcode.ts"
import type { Spawn } from "../electron/live.ts"
import { createPlaymioServer } from "./http.ts"
import { subsonicQuality, verifySubsonicAuth } from "./subsonic.ts"

type SubsonicJson = { "subsonic-response": Record<string, any> }

function authQuery(password: string, extra: Record<string, string> = {}) {
  const salt = "mysalt123"
  const token = createHash("md5").update(`${password}${salt}`).digest("hex")
  return new URLSearchParams({ u: "playmio", t: token, s: salt, v: "1.16.1", c: "amperfy", f: "json", ...extra }).toString()
}

test("verifySubsonicAuth validates MD5 token+salt, enc: hex password, and plain password", () => {
  const pass = "gym-pass-99"
  assert.equal(verifySubsonicAuth(new URLSearchParams(), ""), true)
  assert.equal(verifySubsonicAuth(new URLSearchParams(), pass), false)

  const salt = "abc"
  const token = createHash("md5").update(`${pass}${salt}`).digest("hex")
  assert.equal(verifySubsonicAuth(new URLSearchParams({ u: "me", t: token, s: salt }), pass), true)
  assert.equal(verifySubsonicAuth(new URLSearchParams({ u: "me", t: "deadbeef", s: salt }), pass), false)

  const hex = Buffer.from(pass, "utf8").toString("hex")
  assert.equal(verifySubsonicAuth(new URLSearchParams({ u: "me", p: `enc:${hex}` }), pass), true)
  assert.equal(verifySubsonicAuth(new URLSearchParams({ u: "me", p: pass }), pass), true)
  assert.equal(verifySubsonicAuth(new URLSearchParams({ u: "me", p: "wrong" }), pass), false)
})

test("subsonicQuality maps maxBitRate and raw format to Playmio quality tiers", () => {
  assert.equal(subsonicQuality("128", null), "mobile")
  assert.equal(subsonicQuality("192", null), "high")
  assert.equal(subsonicQuality("320", null), "original")
  assert.equal(subsonicQuality("0", null), "original")
  assert.equal(subsonicQuality("128", "raw"), "original")
})

test("OpenSubsonic REST API supports auth, XML/JSON, browsing, search, playlists, starring, covers, and transcoded streaming", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "playmio-subsonic-test-"))
  const musicDir = path.join(root, "music")
  const dataDir = path.join(root, "data")
  const coversDir = path.join(dataDir, "covers")
  await fs.mkdir(musicDir, { recursive: true })
  await fs.mkdir(coversDir, { recursive: true })

  // Copy tagged FLAC fixture so artist/album/genre metadata is populated and
  // maxBitRate=128 exercises FLAC -> M4A transcoding.
  const fixtureFlac = path.join(import.meta.dirname, "../electron/fixtures/tagged.flac")
  await fs.copyFile(fixtureFlac, path.join(musicDir, "song.flac"))

  const coverHash = createHash("sha256").update("subsonic-cover").digest("hex")
  const coverName = `${coverHash}.png`
  const coverBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])
  await fs.writeFile(path.join(coversDir, coverName), coverBytes)

  const library = new LocalLibrary(path.join(dataDir, "library.json"), { coversDir })
  await library.load()
  const imported = await library.addFolder(musicDir)
  const localTrack = imported.tracks[0]!
  // Attach synthetic cover and tag edit to verify tagEdits + cover lookup.
  library.tracks.set(localTrack.id, { ...localTrack, cover: coverName })
  await library.savePreferences({
    ...library.snapshot(),
    tagEdits: { [localTrack.id]: { artist: "Daft Punk", albumArtist: "Daft Punk", album: "Discovery", genre: "Electronic", year: 2001 } },
  })
  const ytAdded = await library.addVideos([{ url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", title: "Live Gym Mix", channel: "GymChannel", isLive: false }])
  const ytId = ytAdded.imported[0]!

  const transcodedBytes = Buffer.from("ftypM4A-subsonic-128k-stream")
  const ytBytes = Buffer.from("YOUTUBE-RAW-AUDIO-STREAM")
  const fakeFfmpeg: Spawn = (_cmd, args) => {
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
  const transcoder = new TranscodeCache({ cacheDir: path.join(dataDir, "transcode"), spawn: fakeFfmpeg })

  const password = "ios-subsonic-secret"
  const playmio = createPlaymioServer({
    library,
    coversDir,
    password,
    sessionSecret: "unused-for-rest",
    heartbeatMs: 0,
    transcoder,
    youtube: {
      resolve: async () => ({ url: "https://yt.example/audio", isLive: false }),
      fetch: async () => new Response(ytBytes, { status: 200, headers: { "content-type": "audio/mp4", "content-length": String(ytBytes.length), "accept-ranges": "bytes" } }),
    },
  })
  await new Promise<void>((resolve) => playmio.server.listen(0, "127.0.0.1", () => resolve()))
  const addr = playmio.server.address()
  assert.ok(addr && typeof addr === "object")
  const baseUrl = `http://127.0.0.1:${addr.port}`

  try {
    // Rejects wrong credentials with Subsonic error code 40.
    const unauth = await (await fetch(`${baseUrl}/rest/ping.view?u=playmio&p=wrong&f=json`)).json() as SubsonicJson
    assert.equal(unauth["subsonic-response"].status, "failed")
    assert.equal(unauth["subsonic-response"].error.code, 40)

    // XML default response works for clients that probe XML first (e.g. Amperfy).
    const xmlPing = await fetch(`${baseUrl}/rest/ping.view?${authQuery(password, { f: "xml" })}`)
    assert.equal(xmlPing.status, 200)
    assert.match(xmlPing.headers.get("content-type") ?? "", /application\/xml/)
    const xmlText = await xmlPing.text()
    assert.match(xmlText, /status="ok"/)
    assert.match(xmlText, /openSubsonic="true"/)

    // Artists / Albums / Songs reflect tagEdits.
    const artistsRes = await (await fetch(`${baseUrl}/rest/getArtists.view?${authQuery(password)}`)).json() as SubsonicJson
    const artistEntries = artistsRes["subsonic-response"].artists.index.flatMap((idx: any) => idx.artist)
    const daft = artistEntries.find((a: any) => a.name === "Daft Punk")
    assert.ok(daft)

    const artistDetail = await (await fetch(`${baseUrl}/rest/getArtist.view?${authQuery(password, { id: daft.id })}`)).json() as SubsonicJson
    const discovery = artistDetail["subsonic-response"].artist.album[0]
    assert.equal(discovery.name, "Discovery")
    assert.equal(discovery.year, 2001)

    const albumDetail = await (await fetch(`${baseUrl}/rest/getAlbum.view?${authQuery(password, { id: discovery.id })}`)).json() as SubsonicJson
    assert.equal(albumDetail["subsonic-response"].album.song[0].id, localTrack.id)

    // Search3 finds both local and YouTube tracks.
    const search = await (await fetch(`${baseUrl}/rest/search3.view?${authQuery(password, { query: "Gym" })}`)).json() as SubsonicJson
    assert.equal(search["subsonic-response"].searchResult3.song[0].id, ytId)

    // Star / Unstar and scrobble persist to Playmio library.
    await fetch(`${baseUrl}/rest/star.view?${authQuery(password, { id: localTrack.id })}`)
    const starred = await (await fetch(`${baseUrl}/rest/getStarred2.view?${authQuery(password)}`)).json() as SubsonicJson
    assert.equal(starred["subsonic-response"].starred2.song.length, 1)
    assert.equal(starred["subsonic-response"].starred2.song[0].id, localTrack.id)

    await fetch(`${baseUrl}/rest/scrobble.view?${authQuery(password, { id: localTrack.id })}`)
    assert.equal(library.snapshot().recent[0], localTrack.id)

    // Playlist create (via POST form body), get, update, delete.
    const createBody = new URLSearchParams({ name: "Treino iOS", songId: localTrack.id })
    const created = await (await fetch(`${baseUrl}/rest/createPlaylist.view?${authQuery(password)}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: createBody.toString(),
    })).json() as SubsonicJson
    const plId = created["subsonic-response"].playlist.id
    assert.equal(created["subsonic-response"].playlist.songCount, 1)

    await fetch(`${baseUrl}/rest/updatePlaylist.view?${authQuery(password, { playlistId: plId, songIdToAdd: ytId })}`)
    const plDetail = await (await fetch(`${baseUrl}/rest/getPlaylist.view?${authQuery(password, { id: plId })}`)).json() as SubsonicJson
    assert.equal(plDetail["subsonic-response"].playlist.entry.length, 2)

    await fetch(`${baseUrl}/rest/deletePlaylist.view?${authQuery(password, { id: plId })}`)
    const allPlaylists = await (await fetch(`${baseUrl}/rest/getPlaylists.view?${authQuery(password)}`)).json() as SubsonicJson
    assert.equal(allPlaylists["subsonic-response"].playlists.playlist.length, 0)

    // Cover art lookup by album ID and cover filename.
    const coverRes = await fetch(`${baseUrl}/rest/getCoverArt.view?${authQuery(password, { id: discovery.id })}`)
    assert.equal(coverRes.status, 200)
    assert.deepEqual(Buffer.from(await coverRes.arrayBuffer()), coverBytes)

    // Stream with maxBitRate=128 triggers faststart M4A transcode + byte range.
    const streamRes = await fetch(`${baseUrl}/rest/stream.view?${authQuery(password, { id: localTrack.id, maxBitRate: "128" })}`, {
      headers: { Range: "bytes=0-7" },
    })
    assert.equal(streamRes.status, 206)
    assert.equal(streamRes.headers.get("content-type"), "audio/mp4")
    assert.deepEqual(Buffer.from(await streamRes.arrayBuffer()), transcodedBytes.subarray(0, 8))

    // Stream YouTube track with format=raw proxies original audio.
    const ytStream = await fetch(`${baseUrl}/rest/stream.view?${authQuery(password, { id: ytId, format: "raw" })}`)
    assert.equal(ytStream.status, 200)
    assert.deepEqual(Buffer.from(await ytStream.arrayBuffer()), ytBytes)
  } finally {
    await playmio.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})
