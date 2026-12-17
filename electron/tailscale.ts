import { execFile } from "node:child_process"
import os from "node:os"
import { promisify } from "node:util"
import type { TailscaleStatus } from "../shared/types.ts"
import { MAX_REMOTE_PORT, MIN_REMOTE_PORT } from "./remote.ts"

const execFileAsync = promisify(execFile)

export const TAILSCALE_DOWNLOAD_URL = "https://tailscale.com/download"

export type ExecTailscale = (binary: string, args: string[]) => Promise<{ stdout: string; stderr: string }>

type ExecError = Error & { code?: string | number; stdout?: string; stderr?: string; killed?: boolean }

const defaultExec: ExecTailscale = async (binary, args) => {
  const result = await execFileAsync(binary, args, { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 })
  return { stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") }
}

export function candidateBinaries(platform: NodeJS.Platform = process.platform): string[] {
  if (platform === "darwin") {
    return ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"]
  }
  if (platform === "win32") {
    return ["tailscale", "C:\\Program Files\\Tailscale\\tailscale.exe"]
  }
  return ["tailscale", "/usr/bin/tailscale", "/usr/local/bin/tailscale"]
}

export function isAllowedTailscaleUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== "https:") return false
    if (parsed.origin === "https://login.tailscale.com") return true
    if (parsed.origin === "https://tailscale.com" && (parsed.pathname === "/download" || parsed.pathname.startsWith("/download/"))) return true
    return false
  } catch {
    return false
  }
}

export function extractTailscaleActionUrl(text: string): string | undefined {
  const match = /https:\/\/login\.tailscale\.com\/[^\s"'<>]+/i.exec(text)
  if (!match) return undefined
  const cleaned = match[0].replace(/[.,;:!?)]+$/, "")
  return isAllowedTailscaleUrl(cleaned) ? cleaned : undefined
}

export function isOperatorPermissionError(text: string): boolean {
  return /access denied|permission denied|must be run as root|tailscale set --operator|not allowed to modify/i.test(text)
}

function parseLoopbackPort(proxyTarget: string): number | undefined {
  try {
    const parsed = new URL(proxyTarget)
    if (parsed.protocol !== "http:") return undefined
    if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) return undefined
    const port = Number(parsed.port || "80")
    return Number.isInteger(port) && port > 0 ? port : undefined
  } catch {
    return undefined
  }
}

export function parseServeConfig(rawJson: string, dnsName?: string): { servingTarget?: string; servingPort?: number } {
  let parsed: unknown
  try { parsed = JSON.parse(rawJson) } catch { return {} }
  if (!parsed || typeof parsed !== "object") return {}
  const web = (parsed as { Web?: unknown }).Web
  if (!web || typeof web !== "object") return {}
  const entries = Object.entries(web as Record<string, unknown>)
  const preferredKey = dnsName ? `${dnsName}:443` : ""
  const ordered = preferredKey
    ? [...entries.filter(([k]) => k === preferredKey), ...entries.filter(([k]) => k !== preferredKey)]
    : entries
  for (const [hostPort, config] of ordered) {
    if (!hostPort.endsWith(":443") || !config || typeof config !== "object") continue
    const handlers = (config as { Handlers?: unknown }).Handlers
    if (!handlers || typeof handlers !== "object") continue
    const rootHandler = (handlers as Record<string, unknown>)["/"]
    if (!rootHandler || typeof rootHandler !== "object") continue
    const proxy = (rootHandler as { Proxy?: unknown }).Proxy
    if (typeof proxy === "string" && proxy.trim()) {
      return { servingTarget: proxy.trim(), servingPort: parseLoopbackPort(proxy.trim()) }
    }
  }
  return {}
}

export function parseTailscaleStatus(statusJson: string, serveJson: string | null, targetPort: number): TailscaleStatus {
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(statusJson) as Record<string, unknown>
  } catch {
    return { installed: true, running: false, backendState: "Unknown", error: "Não foi possível ler o status do Tailscale." }
  }
  const backendState = typeof parsed.BackendState === "string" ? parsed.BackendState : "Unknown"
  const running = backendState === "Running"
  const self = parsed.Self && typeof parsed.Self === "object" ? parsed.Self as Record<string, unknown> : undefined
  const rawDns = typeof self?.DNSName === "string" ? self.DNSName.replace(/\.$/, "") : ""
  const dnsName = rawDns || undefined
  const certDomains = Array.isArray(parsed.CertDomains) ? parsed.CertDomains.filter((d): d is string => typeof d === "string" && d.length > 0) : []
  const needsHttpsCert = running && certDomains.length === 0
  const { servingTarget, servingPort } = serveJson ? parseServeConfig(serveJson, dnsName) : {}
  const httpsUrl = running && dnsName && servingPort === targetPort ? `https://${dnsName}` : undefined
  return {
    installed: true,
    running,
    backendState,
    dnsName,
    httpsUrl,
    servingPort,
    servingTarget,
    needsHttpsCert,
  }
}

export type TailscaleServiceOptions = {
  exec?: ExecTailscale
  platform?: NodeJS.Platform
  username?: () => string
}

export class TailscaleService {
  private readonly exec: ExecTailscale
  private readonly platform: NodeJS.Platform
  private readonly username: () => string
  private cachedBinary: string | null = null

  constructor(options: TailscaleServiceOptions = {}) {
    this.exec = options.exec ?? defaultExec
    this.platform = options.platform ?? process.platform
    this.username = options.username ?? (() => {
      try { return os.userInfo().username || "$USER" } catch { return "$USER" }
    })
  }

  private async runCli(args: string[]): Promise<{ stdout: string; stderr: string }> {
    const candidates = this.cachedBinary
      ? [this.cachedBinary, ...candidateBinaries(this.platform).filter((b) => b !== this.cachedBinary)]
      : candidateBinaries(this.platform)
    let lastError: unknown
    for (const binary of candidates) {
      try {
        const result = await this.exec(binary, args)
        this.cachedBinary = binary
        return result
      } catch (caught) {
        const error = caught as ExecError
        if (error?.code === "ENOENT") {
          lastError = error
          continue
        }
        // Binary exists and ran, but returned a non-zero exit code.
        this.cachedBinary = binary
        throw error
      }
    }
    throw lastError ?? Object.assign(new Error("tailscale not found"), { code: "ENOENT" })
  }

  async status(targetPort: number): Promise<TailscaleStatus> {
    let statusOut: string
    try {
      const result = await this.runCli(["status", "--json"])
      statusOut = result.stdout
    } catch (caught) {
      const error = caught as ExecError
      if (error?.code === "ENOENT") {
        return { installed: false, running: false, backendState: "NotInstalled" }
      }
      // `tailscale status --json` still prints valid JSON on stdout when logged out / stopped.
      if (typeof error?.stdout === "string" && error.stdout.trim().startsWith("{")) {
        statusOut = error.stdout
      } else {
        const details = `${error?.stderr ?? ""} ${error?.message ?? ""}`.trim()
        return {
          installed: true,
          running: false,
          backendState: "Error",
          error: details || "Não foi possível consultar o Tailscale.",
        }
      }
    }

    let serveOut: string | null = null
    try {
      const serve = await this.runCli(["serve", "status", "--json"])
      serveOut = serve.stdout
    } catch {
      serveOut = null
    }
    return parseTailscaleStatus(statusOut, serveOut, targetPort)
  }

  async enableServe(port: number): Promise<TailscaleStatus> {
    if (!Number.isInteger(port) || port < MIN_REMOTE_PORT || port > MAX_REMOTE_PORT) {
      return { installed: true, running: false, backendState: "Error", error: "Porta inválida para publicar no Tailscale." }
    }
    try {
      const result = await this.runCli(["serve", "--bg", String(port)])
      const combined = `${result.stdout}\n${result.stderr}`
      const actionUrl = extractTailscaleActionUrl(combined)
      const next = await this.status(port)
      return actionUrl ? { ...next, actionUrl } : next
    } catch (caught) {
      const error = caught as ExecError
      if (error?.code === "ENOENT") {
        return { installed: false, running: false, backendState: "NotInstalled" }
      }
      const combined = `${error?.stdout ?? ""}\n${error?.stderr ?? ""}\n${error?.message ?? ""}`
      const actionUrl = extractTailscaleActionUrl(combined)
      const next = await this.status(port)
      if (actionUrl) {
        return {
          ...next,
          actionUrl,
          error: "O Tailscale Serve ainda precisa ser ativado na sua conta. Clique no botão abaixo para liberar no painel do Tailscale e tente de novo.",
        }
      }
      if (this.platform === "linux" && isOperatorPermissionError(combined)) {
        const user = this.username()
        return {
          ...next,
          operatorHint: `sudo tailscale set --operator=${user}`,
          error: "O Tailscale no Linux exige autorizar o seu usuário uma única vez para gerenciar o Serve sem sudo.",
        }
      }
      const cleanLine = combined.split(/\r?\n/).map((l) => l.trim()).find(Boolean)
      return {
        ...next,
        error: cleanLine || "Não foi possível ativar o Tailscale Serve.",
      }
    }
  }

  async disableServe(port: number): Promise<TailscaleStatus> {
    try {
      try {
        await this.runCli(["serve", "--https=443", "off"])
      } catch (firstError) {
        const err = firstError as ExecError
        if (err?.code === "ENOENT") throw err
        // Older Tailscale CLI versions accept `tailscale serve off`.
        await this.runCli(["serve", "off"])
      }
      return await this.status(port)
    } catch (caught) {
      const error = caught as ExecError
      if (error?.code === "ENOENT") {
        return { installed: false, running: false, backendState: "NotInstalled" }
      }
      const combined = `${error?.stdout ?? ""}\n${error?.stderr ?? ""}\n${error?.message ?? ""}`
      const next = await this.status(port)
      if (this.platform === "linux" && isOperatorPermissionError(combined)) {
        return {
          ...next,
          operatorHint: `sudo tailscale set --operator=${this.username()}`,
          error: "O Tailscale no Linux exige autorizar o seu usuário uma única vez para gerenciar o Serve sem sudo.",
        }
      }
      const cleanLine = combined.split(/\r?\n/).map((l) => l.trim()).find(Boolean)
      return { ...next, error: cleanLine || "Não foi possível desativar o Tailscale Serve." }
    }
  }
}
