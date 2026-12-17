import { spawn as spawnProcess } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import type { AudioQuality, TranscodeCacheStats } from "../shared/types.ts"
import { contentTypes } from "./audio.ts"
import type { Spawn } from "./live.ts"

export type TranscodeQuality = Exclude<AudioQuality, "original">

export const QUALITY_BITRATES: Record<TranscodeQuality, number> = {
  high: 192,
  mobile: 128,
}

export const DEFAULT_MAX_CACHE_BYTES = 512 * 1024 * 1024
export const TRANSCODED_CONTENT_TYPE = "audio/mp4"
export const TRANSCODE_FFMPEG_MISSING = "Instale o ffmpeg para transcodificar áudio para o celular."

// Formats that iOS Safari's <audio> element plays natively with full byte-range
// support. Other formats (FLAC, WAV, OGG, Opus, WebM) are always transcoded to
// faststart M4A/AAC when a mobile/high quality is requested.
const IOS_NATIVE_EXTENSIONS = new Set([".mp3", ".m4a", ".aac"])

const defaultSpawn: Spawn = (command, args) => spawnProcess(command, args, { stdio: ["ignore", "ignore", "pipe"] })
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === "ENOENT"

export function parseAudioQuality(value: unknown): AudioQuality {
  if (value === "high" || value === "mobile") return value
  return "original"
}

// Skips re-encoding files that are already iOS-compatible and at or near the
// target bitrate, saving CPU and avoiding generational quality loss.
export function shouldBypassTranscode(
  filePath: string,
  size: number,
  durationSec: number | undefined,
  quality: TranscodeQuality,
): boolean {
  const ext = path.extname(filePath).toLowerCase()
  if (!IOS_NATIVE_EXTENSIONS.has(ext)) return false
  if (!durationSec || !Number.isFinite(durationSec) || durationSec <= 0 || size <= 0) return false
  const estimatedKbps = (size * 8) / durationSec / 1000
  return estimatedKbps <= QUALITY_BITRATES[quality] * 1.15
}

// Produces a faststart MP4/AAC (.m4a) file whose moov atom sits at byte 0 so
// iOS Safari can probe Range: bytes=0-1, start playback immediately, and seek.
export function transcodeArgs(input: string, output: string, bitrateKbps: number, isUrl = false): string[] {
  return [
    "-hide_banner", "-loglevel", "error", "-nostdin",
    ...(isUrl ? ["-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_on_network_error", "1", "-reconnect_delay_max", "5"] : []),
    "-i", input,
    "-vn", "-map", "0:a:0",
    "-c:a", "aac", "-b:a", `${bitrateKbps}k`,
    "-ac", "2",
    "-movflags", "+faststart",
    "-f", "mp4",
    "-y", output,
  ]
}

export type TranscodeCacheOptions = {
  cacheDir: string
  maxBytes?: number
  spawn?: Spawn
  ffmpeg?: string
  now?: () => number
}

export type TranscodeFileInput = {
  id: string
  filePath: string
  size?: number
  modifiedAt?: number
  duration?: number
  quality: AudioQuality
}

export type TranscodeResult = {
  filePath: string
  contentType: string
  transcoded: boolean
  bypassed: boolean
}

export class TranscodeCache {
  readonly cacheDir: string
  maxBytes: number
  private readonly spawn: Spawn
  private readonly ffmpeg: string
  private readonly now: () => number
  private readonly inFlight = new Map<string, Promise<string>>()
  private readonly activeChildren = new Set<ChildProcess>()

  constructor(options: TranscodeCacheOptions) {
    this.cacheDir = path.resolve(options.cacheDir)
    this.maxBytes = Math.max(0, options.maxBytes ?? DEFAULT_MAX_CACHE_BYTES)
    this.spawn = options.spawn ?? defaultSpawn
    this.ffmpeg = options.ffmpeg ?? "ffmpeg"
    this.now = options.now ?? (() => Date.now())
  }

  setMaxBytes(maxBytes: number) {
    this.maxBytes = Math.max(0, maxBytes)
    void this.prune().catch(() => {})
  }

  async resolveFile(input: TranscodeFileInput): Promise<TranscodeResult> {
    const originalType = contentTypes[path.extname(input.filePath).toLowerCase()] || "application/octet-stream"
    if (input.quality === "original") {
      return { filePath: input.filePath, contentType: originalType, transcoded: false, bypassed: false }
    }
    const stat = await fs.stat(input.filePath)
    const size = input.size ?? stat.size
    const modifiedAt = input.modifiedAt ?? Math.trunc(stat.mtimeMs)
    if (shouldBypassTranscode(input.filePath, size, input.duration, input.quality)) {
      return { filePath: input.filePath, contentType: originalType, transcoded: false, bypassed: true }
    }
    const key = createHash("sha256")
      .update(`file:${input.id}:${size}:${modifiedAt}:${input.quality}`)
      .digest("hex")
    const cached = await this.getOrTranscode(key, input.filePath, QUALITY_BITRATES[input.quality], false)
    return { filePath: cached, contentType: TRANSCODED_CONTENT_TYPE, transcoded: true, bypassed: false }
  }

  async resolveUrl(input: { key: string; url: string; quality: TranscodeQuality; bitrateKbps?: number }): Promise<TranscodeResult> {
    const bitrate = input.bitrateKbps ?? QUALITY_BITRATES[input.quality]
    const hash = createHash("sha256")
      .update(`url:${input.key}:${bitrate}`)
      .digest("hex")
    const cached = await this.getOrTranscode(hash, input.url, bitrate, true)
    return { filePath: cached, contentType: TRANSCODED_CONTENT_TYPE, transcoded: true, bypassed: false }
  }

  private async getOrTranscode(hash: string, input: string, bitrateKbps: number, isUrl: boolean): Promise<string> {
    const finalPath = path.join(this.cacheDir, `${hash}.m4a`)
    try {
      const stat = await fs.stat(finalPath)
      if (stat.isFile() && stat.size > 0) {
        const ts = this.now() / 1000
        await fs.utimes(finalPath, ts, ts).catch(() => {})
        return finalPath
      }
    } catch { /* cache miss */ }

    const pending = this.inFlight.get(hash)
    if (pending) return pending

    const job = this.runFfmpeg(finalPath, input, bitrateKbps, isUrl).finally(() => {
      this.inFlight.delete(hash)
    })
    this.inFlight.set(hash, job)
    return job
  }

  private async runFfmpeg(finalPath: string, input: string, bitrateKbps: number, isUrl: boolean): Promise<string> {
    await fs.mkdir(this.cacheDir, { recursive: true })
    const partPath = `${finalPath}.${randomBytes(6).toString("hex")}.part`
    const args = transcodeArgs(input, partPath, bitrateKbps, isUrl)

    try {
      await new Promise<void>((resolve, reject) => {
        let child: ChildProcess
        try {
          child = this.spawn(this.ffmpeg, args)
        } catch (error) {
          reject(isMissing(error) ? Object.assign(new Error(TRANSCODE_FFMPEG_MISSING), { code: "ENOENT" }) : error)
          return
        }
        this.activeChildren.add(child)
        let stderr = ""
        child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2000) })
        let settled = false
        const finish = (err?: Error) => {
          if (settled) return
          settled = true
          this.activeChildren.delete(child)
          if (err) reject(err)
          else resolve()
        }
        child.once("error", (error) => {
          finish(isMissing(error) ? Object.assign(new Error(TRANSCODE_FFMPEG_MISSING), { code: "ENOENT" }) : error)
        })
        child.once("close", (code, signal) => {
          if (code === 0) finish()
          else finish(new Error(stderr.trim() || `ffmpeg exited with ${signal ?? code}`))
        })
      })
      const stat = await fs.stat(partPath)
      if (!stat.isFile() || stat.size === 0) throw new Error("Transcode produced an empty file.")
      await fs.rename(partPath, finalPath)
      const ts = this.now() / 1000
      await fs.utimes(finalPath, ts, ts).catch(() => {})
      await this.prune()
      return finalPath
    } catch (error) {
      await fs.unlink(partPath).catch(() => {})
      throw error
    }
  }

  async prune(): Promise<number> {
    let entries: string[]
    try { entries = await fs.readdir(this.cacheDir) } catch { return 0 }
    const items: { file: string; size: number; mtimeMs: number }[] = []
    let total = 0
    for (const name of entries) {
      if (!name.endsWith(".m4a")) continue
      const file = path.join(this.cacheDir, name)
      try {
        const stat = await fs.stat(file)
        if (!stat.isFile()) continue
        items.push({ file, size: stat.size, mtimeMs: stat.mtimeMs })
        total += stat.size
      } catch { /* vanished concurrently */ }
    }
    if (total <= this.maxBytes) return 0
    items.sort((a, b) => a.mtimeMs - b.mtimeMs)
    let removed = 0
    for (const item of items) {
      if (total <= this.maxBytes) break
      try {
        await fs.unlink(item.file)
        total -= item.size
        removed++
      } catch { /* ignore */ }
    }
    return removed
  }

  async stats(): Promise<TranscodeCacheStats> {
    let entries: string[]
    try { entries = await fs.readdir(this.cacheDir) } catch { return { bytes: 0, files: 0, maxBytes: this.maxBytes } }
    let bytes = 0
    let files = 0
    for (const name of entries) {
      if (!name.endsWith(".m4a")) continue
      try {
        const stat = await fs.stat(path.join(this.cacheDir, name))
        if (!stat.isFile()) continue
        bytes += stat.size
        files++
      } catch { /* ignore */ }
    }
    return { bytes, files, maxBytes: this.maxBytes }
  }

  async clear(): Promise<void> {
    let entries: string[]
    try { entries = await fs.readdir(this.cacheDir) } catch { return }
    for (const name of entries) {
      if (!name.endsWith(".m4a")) continue
      await fs.unlink(path.join(this.cacheDir, name)).catch(() => {})
    }
  }

  stopAll(): void {
    for (const child of this.activeChildren) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    }
    this.activeChildren.clear()
  }
}
