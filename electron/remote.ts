import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { EventChannels } from "../shared/ipc.ts"
import type { PreferencesUpdate, RemoteAccessSettings, RemoteAccessState, RemoteAccessUpdate } from "../shared/types.ts"
import { loadOrCreateSessionSecret } from "../server/auth.ts"
import { createPlaymioServer, type PlaymioServer, type RemoteYouTubeOptions, type ServerEvent } from "../server/http.ts"
import type { LocalLibrary, SecretCodec } from "./library.ts"
import { ffmpegAvailable } from "./live.ts"
import { DEFAULT_MAX_CACHE_BYTES, TranscodeCache } from "./transcode.ts"

export const DEFAULT_REMOTE_PORT = 3847
export const MIN_REMOTE_PORT = 1024
export const MAX_REMOTE_PORT = 65535
export const MIN_TRANSCODE_MB = 64
export const MAX_TRANSCODE_MB = 4096
export const DEFAULT_TRANSCODE_MB = Math.round(DEFAULT_MAX_CACHE_BYTES / (1024 * 1024))
const MIN_PASSWORD_LENGTH = 4
const MAX_PASSWORD_LENGTH = 200

export type PowerSaveBlockerAdapter = {
  start: () => number
  stop: (id: number) => void
  isStarted?: (id: number) => boolean
}

type StoredConfig = {
  enabled: boolean
  port: number
  bindLan: boolean
  preventSleep: boolean
  transcodeMaxMb: number
  password: string
}

const DEFAULT_CONFIG: StoredConfig = {
  enabled: false,
  port: DEFAULT_REMOTE_PORT,
  bindLan: false,
  preventSleep: true,
  transcodeMaxMb: DEFAULT_TRANSCODE_MB,
  password: "",
}

export function cleanRemotePort(value: unknown, allowZero = false): number {
  const num = Number(value)
  if (!Number.isInteger(num)) return DEFAULT_REMOTE_PORT
  if (allowZero && num === 0) return 0
  if (num < MIN_REMOTE_PORT || num > MAX_REMOTE_PORT) return DEFAULT_REMOTE_PORT
  return num
}

export function cleanTranscodeMaxMb(value: unknown): number {
  const num = Number(value)
  if (!Number.isFinite(num)) return DEFAULT_TRANSCODE_MB
  return Math.max(MIN_TRANSCODE_MB, Math.min(MAX_TRANSCODE_MB, Math.round(num)))
}

function cleanPassword(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, MAX_PASSWORD_LENGTH) : ""
}

export function cleanStoredConfig(raw: unknown, allowZeroPort = false): StoredConfig {
  const value = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
  return {
    enabled: value.enabled === true,
    port: cleanRemotePort(value.port, allowZeroPort),
    bindLan: value.bindLan === true,
    preventSleep: value.preventSleep !== false,
    transcodeMaxMb: cleanTranscodeMaxMb(value.transcodeMaxMb),
    password: cleanPassword(value.password),
  }
}

export function listLanAddresses(interfaces: ReturnType<typeof os.networkInterfaces> = os.networkInterfaces()): string[] {
  const addresses: string[] = []
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue
    for (const entry of entries) {
      if (entry.family === "IPv4" && !entry.internal && entry.address) addresses.push(entry.address)
    }
  }
  return [...new Set(addresses)].sort()
}

export type RemoteServerManagerOptions = {
  dataDir: string
  coversDir: string
  staticDir?: string
  library: LocalLibrary
  enqueue: <T>(action: () => T | Promise<T>) => Promise<T>
  secretCodec?: SecretCodec
  powerSaveBlocker?: PowerSaveBlockerAdapter
  transcoder?: TranscodeCache
  youtube?: RemoteYouTubeOptions
  onPreferencesSaved?: (update: PreferencesUpdate) => void
  onChange?: (state: RemoteAccessState) => void
  checkFfmpeg?: () => Promise<boolean>
  networkInterfaces?: () => ReturnType<typeof os.networkInterfaces>
  allowZeroPort?: boolean
}

export class RemoteServerManager {
  private readonly configFile: string
  private readonly dataDir: string
  private readonly coversDir: string
  private readonly staticDir?: string
  private readonly library: LocalLibrary
  private readonly enqueue: <T>(action: () => T | Promise<T>) => Promise<T>
  private readonly secretCodec?: SecretCodec
  private readonly powerSaveBlocker?: PowerSaveBlockerAdapter
  readonly transcoder: TranscodeCache
  private readonly youtube?: RemoteYouTubeOptions
  private readonly onPreferencesSaved?: (update: PreferencesUpdate) => void
  private readonly onChange?: (state: RemoteAccessState) => void
  private readonly checkFfmpeg: () => Promise<boolean>
  private readonly networkInterfaces: () => ReturnType<typeof os.networkInterfaces>
  private readonly allowZeroPort: boolean

  private config: StoredConfig = { ...DEFAULT_CONFIG }
  private activeServer: PlaymioServer | null = null
  private listeningPort = DEFAULT_REMOTE_PORT
  private listeningHost = "127.0.0.1"
  private sleepBlockerId: number | null = null
  private ffmpegOk: boolean | null = null
  private lastError: string | undefined
  private ops: Promise<unknown> = Promise.resolve()

  constructor(options: RemoteServerManagerOptions) {
    this.dataDir = path.resolve(options.dataDir)
    this.configFile = path.join(this.dataDir, "remote-access.json")
    this.coversDir = options.coversDir
    this.staticDir = options.staticDir
    this.library = options.library
    this.enqueue = options.enqueue
    this.secretCodec = options.secretCodec
    this.powerSaveBlocker = options.powerSaveBlocker
    this.transcoder = options.transcoder ?? new TranscodeCache({ cacheDir: path.join(this.dataDir, "transcode-cache") })
    this.youtube = options.youtube
    this.onPreferencesSaved = options.onPreferencesSaved
    this.onChange = options.onChange
    this.checkFfmpeg = options.checkFfmpeg ?? (() => ffmpegAvailable())
    this.networkInterfaces = options.networkInterfaces ?? (() => os.networkInterfaces())
    this.allowZeroPort = options.allowZeroPort === true
  }

  private runSerialized<T>(action: () => Promise<T>): Promise<T> {
    const next = this.ops.catch(() => {}).then(action)
    this.ops = next
    return next
  }

  async load(): Promise<RemoteAccessState> {
    return this.runSerialized(async () => {
      try {
        const raw = JSON.parse(await fs.readFile(this.configFile, "utf8")) as Record<string, unknown>
        const decryptedPassword = typeof raw.password === "string" && this.secretCodec
          ? this.secretCodec.decrypt(raw.password)
          : raw.password
        this.config = cleanStoredConfig({ ...raw, password: decryptedPassword }, this.allowZeroPort)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          console.error("Unable to read remote-access.json:", (error as Error).message)
        }
        this.config = { ...DEFAULT_CONFIG }
      }
      this.transcoder.setMaxBytes(this.config.transcodeMaxMb * 1024 * 1024)
      if (this.config.enabled && this.config.password.length >= MIN_PASSWORD_LENGTH) {
        await this.applyServerState()
      }
      const snapshot = await this.buildState()
      this.onChange?.(snapshot)
      return snapshot
    })
  }

  async state(): Promise<RemoteAccessState> {
    return this.runSerialized(() => this.buildState())
  }

  async update(input: RemoteAccessUpdate): Promise<RemoteAccessState> {
    return this.runSerialized(async () => {
      const value = (input && typeof input === "object" ? input : {}) as Partial<RemoteAccessUpdate>
      const nextPassword = value.password !== undefined ? cleanPassword(value.password) : this.config.password
      const nextConfig = cleanStoredConfig({
        enabled: value.enabled === true,
        port: value.port,
        bindLan: value.bindLan === true,
        preventSleep: value.preventSleep !== false,
        transcodeMaxMb: value.transcodeMaxMb,
        password: nextPassword,
      }, this.allowZeroPort)

      if (nextConfig.enabled && nextConfig.password.length < MIN_PASSWORD_LENGTH) {
        throw new Error(`Defina uma senha com pelo menos ${MIN_PASSWORD_LENGTH} caracteres antes de ativar o acesso remoto.`)
      }

      const previous = this.config
      this.config = nextConfig
      this.transcoder.setMaxBytes(nextConfig.transcodeMaxMb * 1024 * 1024)
      await this.persist()

      const needsRestart = !this.activeServer
        || previous.port !== nextConfig.port
        || previous.bindLan !== nextConfig.bindLan
        || previous.password !== nextConfig.password

      if (!nextConfig.enabled) {
        await this.stopServer()
        this.lastError = undefined
      } else if (needsRestart) {
        await this.applyServerState()
      } else {
        this.syncSleepBlocker()
      }

      const snapshot = await this.buildState()
      this.onChange?.(snapshot)
      return snapshot
    })
  }

  async clearCache(): Promise<RemoteAccessState> {
    return this.runSerialized(async () => {
      await this.transcoder.clear()
      const snapshot = await this.buildState()
      this.onChange?.(snapshot)
      return snapshot
    })
  }

  broadcast<E extends ServerEvent>(event: E, payload: EventChannels[E]): void {
    this.activeServer?.broadcast(event, payload)
  }

  async close(): Promise<void> {
    return this.runSerialized(async () => {
      this.youtube?.lives?.stopAll()
      this.transcoder.stopAll()
      await this.stopServer()
    })
  }

  private async persist(): Promise<void> {
    await fs.mkdir(this.dataDir, { recursive: true })
    const encodedPassword = this.config.password && this.secretCodec
      ? this.secretCodec.encrypt(this.config.password)
      : this.config.password
    const payload = JSON.stringify({
      version: 1,
      enabled: this.config.enabled,
      port: this.config.port,
      bindLan: this.config.bindLan,
      preventSleep: this.config.preventSleep,
      transcodeMaxMb: this.config.transcodeMaxMb,
      password: encodedPassword,
    }, null, 2)
    const temp = `${this.configFile}.tmp`
    await fs.writeFile(temp, payload, { mode: 0o600 })
    await fs.rename(temp, this.configFile)
  }

  private async applyServerState(): Promise<void> {
    await this.stopServer()
    this.lastError = undefined
    const host = this.config.bindLan ? "0.0.0.0" : "127.0.0.1"
    try {
      const sessionSecret = await loadOrCreateSessionSecret(this.dataDir)
      const instance = createPlaymioServer({
        library: this.library,
        coversDir: this.coversDir,
        staticDir: this.staticDir,
        password: this.config.password,
        sessionSecret,
        transcoder: this.transcoder,
        youtube: this.youtube,
        enqueue: this.enqueue,
        onPreferencesSaved: this.onPreferencesSaved,
      })
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => reject(err)
        instance.server.once("error", onError)
        instance.server.listen(this.config.port, host, () => {
          instance.server.off("error", onError)
          resolve()
        })
      })
      const addr = instance.server.address()
      this.activeServer = instance
      this.listeningHost = host
      this.listeningPort = addr && typeof addr === "object" ? addr.port : this.config.port
      this.syncSleepBlocker()
    } catch (error) {
      this.activeServer = null
      this.stopSleepBlocker()
      const code = (error as NodeJS.ErrnoException).code
      this.lastError = code === "EADDRINUSE"
        ? `A porta ${this.config.port} já está em uso. Escolha outra porta.`
        : error instanceof Error ? error.message : "Não foi possível iniciar o servidor remoto."
    }
  }

  private async stopServer(): Promise<void> {
    this.stopSleepBlocker()
    const current = this.activeServer
    this.activeServer = null
    if (current) await current.close().catch(() => {})
  }

  private syncSleepBlocker(): void {
    if (!this.powerSaveBlocker) return
    const shouldBlock = Boolean(this.activeServer) && this.config.preventSleep
    if (shouldBlock && this.sleepBlockerId === null) {
      this.sleepBlockerId = this.powerSaveBlocker.start()
    } else if (!shouldBlock && this.sleepBlockerId !== null) {
      this.stopSleepBlocker()
    }
  }

  private stopSleepBlocker(): void {
    if (this.sleepBlockerId === null || !this.powerSaveBlocker) return
    const id = this.sleepBlockerId
    this.sleepBlockerId = null
    try {
      if (!this.powerSaveBlocker.isStarted || this.powerSaveBlocker.isStarted(id)) {
        this.powerSaveBlocker.stop(id)
      }
    } catch { /* ignore */ }
  }

  private async buildState(): Promise<RemoteAccessState> {
    if (this.ffmpegOk === null) this.ffmpegOk = await this.checkFfmpeg().catch(() => false)
    const cache = await this.transcoder.stats()
    const running = Boolean(this.activeServer)
    const port = running ? this.listeningPort : this.config.port
    const host = running ? this.listeningHost : (this.config.bindLan ? "0.0.0.0" : "127.0.0.1")
    const urls = running
      ? [
        `http://127.0.0.1:${port}`,
        ...(this.config.bindLan ? listLanAddresses(this.networkInterfaces()).map((ip) => `http://${ip}:${port}`) : []),
      ]
      : []
    const settings: RemoteAccessSettings = {
      enabled: this.config.enabled,
      port: this.config.port,
      bindLan: this.config.bindLan,
      preventSleep: this.config.preventSleep,
      transcodeMaxMb: this.config.transcodeMaxMb,
      passwordSet: Boolean(this.config.password),
    }
    return {
      settings,
      running,
      host,
      port,
      urls,
      tailscaleCommand: `tailscale serve --bg ${port}`,
      preventingSleep: this.sleepBlockerId !== null,
      ffmpegAvailable: this.ffmpegOk,
      cache,
      error: this.lastError,
    }
  }
}
