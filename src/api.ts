import type { AudioQuality, Library, PreferencesPatch, PreferencesUpdate, Track } from "../shared/types"

export type AppMode = "desktop" | "remote" | "browser"
export type AuthStatus = { required: boolean; authenticated: boolean }

const REMOTE_QUALITY_KEY = "playmio:remote-quality"
const EVENTS_RETRY_MS = 5000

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

export async function saveRemotePreferences(patch: PreferencesPatch): Promise<number> {
  const res = await fetch("./api/preferences", {
    method: "PATCH",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  })
  if (!res.ok) throw new Error("Não foi possível salvar as alterações no servidor.")
  return (await res.json() as { revision: number }).revision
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

// onReconnect runs when the stream opens after an interruption, during which
// events may have been missed.
export function subscribeRemoteEvents(handlers: {
  onTracks: (tracks: Track[]) => void
  onMoved: (moved: Record<string, string>) => void
  onPreferences: (update: PreferencesUpdate) => void
  onReconnect: () => void
}): () => void {
  let source: EventSource
  let retry: number | undefined
  let interrupted = false
  const connect = () => {
    source = new EventSource("./api/events", { withCredentials: true })
    const listen = <T>(event: string, handler: (payload: T) => void) => source.addEventListener(event, (message) => {
      try { handler(JSON.parse((message as MessageEvent<string>).data) as T) } catch { /* ignore malformed event */ }
    })
    listen("library:tracks", handlers.onTracks)
    listen("library:moved", handlers.onMoved)
    listen("library:preferences", handlers.onPreferences)
    source.onopen = () => {
      if (interrupted) handlers.onReconnect()
      interrupted = false
    }
    source.onerror = () => {
      interrupted = true
      // The browser stops retrying after an HTTP error, such as a proxy's 502
      // while the server restarts.
      if (source.readyState === EventSource.CLOSED) retry = window.setTimeout(connect, EVENTS_RETRY_MS)
    }
  }
  connect()
  return () => { window.clearTimeout(retry); source.close() }
}
