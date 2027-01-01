import { test } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import type { ChildProcess } from "node:child_process"
import type { Spawn } from "./live.ts"
import {
  TranscodeCache,
  TRANSCODED_CONTENT_TYPE,
  TRANSCODE_FFMPEG_MISSING,
  parseAudioQuality,
  shouldBypassTranscode,
  transcodeArgs,
} from "./transcode.ts"

class FakeFfmpeg extends EventEmitter {
  stderr = new PassThrough()
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  args: string[]
  constructor(args: string[]) {
    super()
    this.args = args
  }
  kill(signal: NodeJS.Signals = "SIGTERM") {
    this.signalCode = signal
    setImmediate(() => this.emit("close", null, signal))
    return true
  }
}

test("parseAudioQuality accepts high/mobile and defaults everything else to original", () => {
  assert.equal(parseAudioQuality("mobile"), "mobile")
  assert.equal(parseAudioQuality("high"), "high")
  assert.equal(parseAudioQuality("original"), "original")
  assert.equal(parseAudioQuality("lossless"), "original")
  assert.equal(parseAudioQuality(null), "original")
})

test("shouldBypassTranscode only bypasses iOS-native files already at or below the target bitrate", () => {
  // 128 kbps MP3 (3 minutes = ~2.88 MB) bypasses both mobile (128k) and high (192k).
  const mp3_128k_size = Math.round((128 * 1000 * 180) / 8)
  assert.equal(shouldBypassTranscode("/music/song.mp3", mp3_128k_size, 180, "mobile"), true)
  assert.equal(shouldBypassTranscode("/music/song.m4a", mp3_128k_size, 180, "high"), true)

  // 320 kbps MP3 is transcoded for mobile (128k) and high (192k).
  const mp3_320k_size = Math.round((320 * 1000 * 180) / 8)
  assert.equal(shouldBypassTranscode("/music/song.mp3", mp3_320k_size, 180, "mobile"), false)
  assert.equal(shouldBypassTranscode("/music/song.mp3", mp3_320k_size, 180, "high"), false)

  // FLAC, WAV, OGG, Opus, WebM never bypass even if small (iOS Safari cannot play OGG/Opus/WebM).
  assert.equal(shouldBypassTranscode("/music/song.flac", 100_000, 180, "mobile"), false)
  assert.equal(shouldBypassTranscode("/music/song.ogg", 100_000, 180, "mobile"), false)
  assert.equal(shouldBypassTranscode("/music/song.opus", 100_000, 180, "mobile"), false)
  assert.equal(shouldBypassTranscode("/music/song.wav", 100_000, 180, "mobile"), false)

  // Unknown duration never blindly bypasses.
  assert.equal(shouldBypassTranscode("/music/song.mp3", 100_000, undefined, "mobile"), false)
})

test("transcodeArgs emits faststart MP4/AAC flags and adds reconnect flags for URLs", () => {
  const localArgs = transcodeArgs("/music/a.flac", "/tmp/out.part", 128, false)
  assert.ok(localArgs.includes("-aac_coder"))
  assert.ok(localArgs.includes("fast"))
  assert.ok(localArgs.includes("-movflags"))
  assert.ok(localArgs.includes("+faststart"))
  assert.ok(localArgs.includes("128k"))
  assert.ok(!localArgs.includes("-reconnect"))

  const urlArgs = transcodeArgs("https://example.com/audio", "/tmp/out.part", 192, true)
  assert.ok(urlArgs.includes("-reconnect"))
  assert.ok(urlArgs.includes("192k"))
})

test("TranscodeCache deduplicates concurrent jobs, reuses cached files, and evicts oldest entries (LRU)", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "playmio-transcode-test-"))
  try {
    const cacheDir = path.join(root, "cache")
    const trackA = path.join(root, "a.flac")
    const trackB = path.join(root, "b.flac")
    await fs.writeFile(trackA, Buffer.alloc(1024, 1))
    await fs.writeFile(trackB, Buffer.alloc(1024, 2))

    let clock = 1_700_000_000_000
    let spawnCount = 0
    const spawn: Spawn = (_cmd, args) => {
      spawnCount++
      const output = args[args.length - 1]!
      const child = new FakeFfmpeg(args)
      setTimeout(() => {
        void fs.writeFile(output, Buffer.alloc(60, spawnCount)).then(() => {
          child.exitCode = 0
          child.emit("close", 0, null)
        })
      }, 15)
      return child as unknown as ChildProcess
    }

    // Cache cap holds only one 60-byte transcoded file.
    const cache = new TranscodeCache({ cacheDir, maxBytes: 80, spawn, now: () => (clock += 5_000) })

    // Concurrent requests for the same track share one ffmpeg invocation.
    const [r1, r2] = await Promise.all([
      cache.resolveFile({ id: "a".repeat(64), filePath: trackA, duration: 180, quality: "mobile" }),
      cache.resolveFile({ id: "a".repeat(64), filePath: trackA, duration: 180, quality: "mobile" }),
    ])
    assert.equal(spawnCount, 1)
    assert.equal(r1.filePath, r2.filePath)
    assert.equal(r1.contentType, TRANSCODED_CONTENT_TYPE)
    assert.equal(r1.transcoded, true)

    // Subsequent request hits cache without spawning ffmpeg.
    const r3 = await cache.resolveFile({ id: "a".repeat(64), filePath: trackA, duration: 180, quality: "mobile" })
    assert.equal(spawnCount, 1)
    assert.equal(r3.filePath, r1.filePath)

    // Second track triggers LRU eviction of trackA because 60 + 60 > 80.
    const rB = await cache.resolveFile({ id: "b".repeat(64), filePath: trackB, duration: 180, quality: "mobile" })
    assert.equal(spawnCount, 2)
    assert.notEqual(rB.filePath, r1.filePath)
    const stats = await cache.stats()
    assert.equal(stats.files, 1)
    assert.equal(stats.bytes, 60)

    await cache.clear()
    const empty = await cache.stats()
    assert.equal(empty.files, 0)
    assert.equal(empty.bytes, 0)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("TranscodeCache cleans up partial files on failure and reports missing ffmpeg", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "playmio-transcode-err-"))
  try {
    const cacheDir = path.join(root, "cache")
    const track = path.join(root, "a.flac")
    await fs.writeFile(track, Buffer.alloc(128, 3))

    const missingSpawn: Spawn = () => {
      const child = new FakeFfmpeg([])
      setImmediate(() => {
        child.emit("error", Object.assign(new Error("spawn ffmpeg ENOENT"), { code: "ENOENT" }))
      })
      return child as unknown as ChildProcess
    }
    const cache = new TranscodeCache({ cacheDir, spawn: missingSpawn })
    await assert.rejects(
      () => cache.resolveFile({ id: "c".repeat(64), filePath: track, duration: 180, quality: "mobile" }),
      (error: Error) => error.message === TRANSCODE_FFMPEG_MISSING,
    )
    const remaining = await fs.readdir(cacheDir)
    assert.deepEqual(remaining, [])
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("TranscodeCache stopAll kills active ffmpeg jobs", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "playmio-transcode-stop-"))
  try {
    const cacheDir = path.join(root, "cache")
    const track = path.join(root, "a.flac")
    await fs.writeFile(track, Buffer.alloc(128, 4))

    let spawned: FakeFfmpeg | undefined
    const spawn: Spawn = (_cmd, args) => {
      spawned = new FakeFfmpeg(args)
      return spawned as unknown as ChildProcess
    }
    const cache = new TranscodeCache({ cacheDir, spawn })
    const promise = cache.resolveFile({ id: "d".repeat(64), filePath: track, duration: 180, quality: "mobile" })
    // Wait until ffmpeg has been spawned.
    while (!spawned) await new Promise((resolve) => setImmediate(resolve))
    cache.stopAll()
    await assert.rejects(() => promise)
    assert.equal(spawned.signalCode, "SIGKILL")
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("TranscodeCache warmFile serializes background pre-warming and prioritizes front requests", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "playmio-transcode-warm-"))
  try {
    const cacheDir = path.join(root, "cache")
    const files = ["a.flac", "b.flac", "c.flac"].map((name) => path.join(root, name))
    for (const file of files) await fs.writeFile(file, Buffer.alloc(1024, 1))

    const order: string[] = []
    let active = 0
    let maxActive = 0
    const pending: (() => void)[] = []
    const spawn: Spawn = (_cmd, args) => {
      active++
      maxActive = Math.max(maxActive, active)
      const input = args[args.indexOf("-i") + 1]!
      const output = args[args.length - 1]!
      order.push(path.basename(input))
      const child = new FakeFfmpeg(args)
      pending.push(() => {
        void fs.writeFile(output, Buffer.alloc(32, 7)).then(() => {
          active--
          child.exitCode = 0
          child.emit("close", 0, null)
        })
      })
      return child as unknown as ChildProcess
    }

    const cache = new TranscodeCache({ cacheDir, spawn })
    cache.warmFile({ id: "1".repeat(64), filePath: files[0], duration: 180, quality: "mobile" })
    cache.warmFile({ id: "2".repeat(64), filePath: files[1], duration: 180, quality: "mobile" })
    // Front prefetch jumps ahead of b.flac while a.flac is still running.
    cache.warmFile({ id: "3".repeat(64), filePath: files[2], duration: 180, quality: "mobile" }, { front: true })

    // Drain all 3 sequential background jobs.
    for (let step = 0; step < 3; step++) {
      while (!pending.length) await new Promise((resolve) => setImmediate(resolve))
      pending.shift()!()
    }
    // Await completion of the last queued job (joins in-flight or hits cache; must not respawn).
    await cache.resolveFile({ id: "2".repeat(64), filePath: files[1], duration: 180, quality: "mobile" })
    const stats = await cache.stats()
    assert.equal(maxActive, 1)
    assert.deepEqual(order, ["a.flac", "c.flac", "b.flac"])
    assert.equal(stats.files, 3)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
