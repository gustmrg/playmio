import fs from "node:fs/promises"
import path from "node:path"
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"

export const SESSION_COOKIE = "playmio_session"
const DEFAULT_MAX_AGE_SECONDS = 30 * 24 * 60 * 60

// Hash both inputs before comparing so length differences never leak via timing.
export function verifyPassword(input: string, expected: string): boolean {
  const a = createHash("sha256").update(input).digest()
  const b = createHash("sha256").update(expected).digest()
  return timingSafeEqual(a, b)
}

export function signSession(secret: string, expiresAtMs: number): string {
  const payload = String(expiresAtMs)
  const mac = createHmac("sha256", secret).update(payload).digest("hex")
  return `${payload}.${mac}`
}

export function verifySessionToken(token: string, secret: string, now = Date.now()): boolean {
  const dot = token.indexOf(".")
  if (dot <= 0) return false
  const payload = token.slice(0, dot)
  const signature = token.slice(dot + 1)
  if (!/^\d+$/.test(payload) || !/^[a-f0-9]{64}$/.test(signature)) return false
  const expiresAt = Number(payload)
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return false
  const expected = createHmac("sha256", secret).update(payload).digest("hex")
  return timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(expected, "hex"))
}

export function parseCookies(header: string | undefined): Record<string, string> {
  if (!header) return {}
  const cookies: Record<string, string> = {}
  for (const part of header.split(";")) {
    const index = part.indexOf("=")
    if (index <= 0) continue
    const name = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (name) cookies[name] = value
  }
  return cookies
}

export function isAuthenticated(cookieHeader: string | undefined, secret: string, now = Date.now()): boolean {
  const token = parseCookies(cookieHeader)[SESSION_COOKIE]
  return Boolean(token && verifySessionToken(token, secret, now))
}

export function createSessionCookie(secret: string, secure: boolean, maxAgeSeconds = DEFAULT_MAX_AGE_SECONDS, now = Date.now()): string {
  const token = signSession(secret, now + maxAgeSeconds * 1000)
  const parts = [`${SESSION_COOKIE}=${token}`, "HttpOnly", "SameSite=Lax", "Path=/", `Max-Age=${maxAgeSeconds}`]
  if (secure) parts.push("Secure")
  return parts.join("; ")
}

export function clearSessionCookie(secure: boolean): string {
  const parts = [`${SESSION_COOKIE}=`, "HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=0"]
  if (secure) parts.push("Secure")
  return parts.join("; ")
}

// Persists a generated session secret in the data directory so browser sessions
// survive server restarts and Watchtower container updates.
export async function loadOrCreateSessionSecret(dataDir: string, envSecret?: string): Promise<string> {
  const trimmed = envSecret?.trim()
  if (trimmed) return trimmed
  const file = path.join(dataDir, "session.secret")
  try {
    const existing = (await fs.readFile(file, "utf8")).trim()
    if (existing.length >= 32) return existing
  } catch { /* create a new secret below */ }
  await fs.mkdir(dataDir, { recursive: true })
  const secret = randomBytes(32).toString("hex")
  await fs.writeFile(file, `${secret}\n`, { mode: 0o600 })
  return secret
}
