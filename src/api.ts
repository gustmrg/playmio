import type { AudioQuality, Library, Preferences, Track } from "../shared/types"

export type AppMode = "desktop" | "remote" | "browser"
export type AuthStatus = { required: boolean; authenticated: boolean }

const REMOTE_QUALITY_KEY = "playmio:remote-quality"

export const isDesktop = () => Boolean(window.desktop)

function defaultRemoteQuality(): AudioQuality {
  if (typeof window === "undefined") return "original"
  const ua = navigator.userAgent || ""
  if (/iPhone|iPad|iPod|Android|Mobile/i.test(ua)) return "mobile"
  if (typeof window.matchMedia === "function" && window.matchMedia("(max-width: 767px)").matches) return "mobile"
  return "original"
}

export function getRemoteQuality(): AudioQuality {
  try {
    const saved = window.localStorage.getItem(REMOTE_QUALITY_KEY)
    if (saved === "original" || saved === "high" || saved === "mobile") return saved
  } catch { /* ignore storage errors */ }
  return defaultRemoteQuality()
}

export function setRemoteQuality(quality: AudioQuality): void {
  try { window.localStorage.setItem(REMOTE_QUALITY_KEY, quality) } catch { /* ignore storage errors */ }
}

export function trackMediaUrl(track: Pick<Track, "id" | "url" | "source" | "isLive">, quality: AudioQuality = "original"): string | undefined {
  if (track.source === "youtube") {
    if (isDesktop()) return undefined
    if (track.isLive) return `./media/live/${track.id}`
    return quality === "original" ? `./media/youtube/${track.id}` : `./media/youtube/${track.id}?quality=${quality}`
  }
  if (track.url) return track.url
  if (isDesktop()) return `playmio://track/${track.id}`
  return quality === "original" ? `./media/track/${track.id}` : `./media/track/${track.id}?quality=${quality}`
}

export function coverMediaUrl(track?: { cover?: string }): string | undefined {
  if (!track?.cover) return undefined
  return isDesktop() ? `playmio://cover/${track.cover}` : `./media/cover/${track.cover}`
}

// Probes the same origin for the Playmio headless server. Vite's dev preview
// returns HTML for unknown routes, so we check both status and JSON content-type.
export async function detectRemoteServer(): Promise<AuthStatus | null> {
  if (isDesktop()) return null
  try {
    const res = await fetch("./api/auth/status", {
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    })
    if (!res.ok) return null
    const type = res.headers.get("content-type") ?? ""
    if (!type.includes("application/json")) return null
    const data = await res.json() as Partial<AuthStatus>
    if (typeof data.required !== "boolean" || typeof data.authenticated !== "boolean") return null
    return { required: data.required, authenticated: data.authenticated }
  } catch {
    return null
  }
}

export async function loadRemoteLibrary(): Promise<Library> {
  const res = await fetch("./api/library", { credentials: "same-origin" })
  if (!res.ok) throw new Error(res.status === 401 ? "Autenticação necessária." : "Não foi possível carregar a biblioteca do servidor.")
  return res.json() as Promise<Library>
}

export async function saveRemotePreferences(preferences: Preferences): Promise<void> {
  const res = await fetch("./api/preferences", {
    method: "PUT",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(preferences),
  })
  if (!res.ok) throw new Error("Não foi possível salvar as alterações no servidor.")
}

export async function loginRemote(password: string): Promise<void> {
  const res = await fetch("./api/auth/login", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  })
  if (res.ok) return
  let message = "Senha incorreta."
  try {
    const body = await res.json() as { error?: string }
    if (body.error) message = body.error
  } catch { /* fallback message */ }
  throw new Error(message)
}

export async function logoutRemote(): Promise<void> {
  await fetch("./api/auth/logout", { method: "POST", credentials: "same-origin" })
}

export function subscribeRemoteEvents(handlers: {
  onTracks: (tracks: Track[]) => void
  onMoved: (moved: Record<string, string>) => void
}): () => void {
  const source = new EventSource("./api/events", { withCredentials: true })
  source.addEventListener("library:tracks", (event) => {
    try { handlers.onTracks(JSON.parse((event as MessageEvent<string>).data) as Track[]) } catch { /* ignore malformed event */ }
  })
  source.addEventListener("library:moved", (event) => {
    try { handlers.onMoved(JSON.parse((event as MessageEvent<string>).data) as Record<string, string>) } catch { /* ignore malformed event */ }
  })
  return () => source.close()
}
