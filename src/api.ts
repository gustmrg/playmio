import type {
  AudioQuality, DiscoverResult, DiscoverSettings, DiscoverTest, Library, PreferencesPatch, PreferencesUpdate,
  PreparedTorrentTrack, SaveStarted, TorrentExpansion, TorrentProgress, TorrentSaved, Track,
} from "../shared/types"

export type AppMode = "desktop" | "remote" | "browser"
export type AuthStatus = { required: boolean; authenticated: boolean }
export type RemoteDiscoverStatus = { enabled: boolean; allowSettings: boolean; configured: boolean; saveFolder: string }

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

async function requestJson<T>(url: string, init: RequestInit, fallbackError: string): Promise<T> {
  const res = await fetch(url, { credentials: "same-origin", ...init })
  if (res.ok) return res.json() as Promise<T>
  let message = fallbackError
  try {
    const body = await res.json() as { error?: string }
    if (body.error) message = body.error
  } catch { /* fallback message */ }
  throw new Error(message)
}

const postJson = <T>(url: string, body: unknown, fallbackError: string) => requestJson<T>(url, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
}, fallbackError)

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

export async function getRemoteDiscoverStatus(): Promise<RemoteDiscoverStatus> {
  try {
    const res = await fetch("./api/discover/status", { credentials: "same-origin", headers: { Accept: "application/json" } })
    if (!res.ok) return { enabled: false, allowSettings: false, configured: false, saveFolder: "" }
    const data = await res.json() as Partial<RemoteDiscoverStatus>
    return {
      enabled: data.enabled === true,
      allowSettings: data.allowSettings === true,
      configured: data.configured === true,
      saveFolder: typeof data.saveFolder === "string" ? data.saveFolder : "",
    }
  } catch {
    return { enabled: false, allowSettings: false, configured: false, saveFolder: "" }
  }
}

export function saveRemoteDiscoverSettings(settings: DiscoverSettings): Promise<{ settings: DiscoverSettings; revision: number }> {
  return requestJson("./api/discover/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(settings),
  }, "Não foi possível salvar as configurações do indexador.")
}

export const testRemoteDiscover = (settings: DiscoverSettings) =>
  postJson<DiscoverTest>("./api/discover/test", settings, "Falha ao conectar ao indexador.")

export const searchRemoteDiscover = (query: string) =>
  postJson<{ results: DiscoverResult[] }>("./api/discover/search", { query }, "Não foi possível buscar no indexador.")

export const expandRemoteTorrent = (source: string) =>
  postJson<TorrentExpansion>("./api/torrent/expand", { source }, "Não foi possível ler os metadados deste torrent.")

export const prepareRemoteTorrent = (source: string, fileIndex: number) =>
  postJson<PreparedTorrentTrack>("./api/torrent/prepare", { source, fileIndex }, "Não foi possível preparar este torrent para reprodução.")

export const releaseRemoteTorrent = (id: string) =>
  postJson<{ ok: true }>("./api/torrent/release", { id }, "Não foi possível liberar o torrent.")

export const stopRemoteTorrent = (infoHash: string) =>
  postJson<{ ok: true }>("./api/torrent/stop", { infoHash }, "Não foi possível interromper o download.")

export const stopRemoteTorrents = (includeSaves = false) =>
  postJson<{ ok: true }>("./api/torrent/stop", { includeSaves }, "Não foi possível interromper os downloads.")

export const saveRemoteTorrent = (source: string, fileIndexes: number[]) =>
  postJson<SaveStarted>("./api/torrent/save", { source, fileIndexes }, "Não foi possível salvar este torrent na biblioteca.")

export const saveRemoteTorrentTrack = (id: string) =>
  postJson<SaveStarted>("./api/torrent/save-track", { id }, "Não foi possível salvar esta música na biblioteca.")

export function prefetchRemoteTracks(ids: string[], quality: AudioQuality): void {
  if (!ids.length || quality === "original") return
  void fetch("./api/media/prefetch", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids, quality }),
  }).catch(() => { /* best-effort background prefetch */ })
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
  onTorrentProgress?: (snapshot: TorrentProgress[]) => void
  onTorrentSaved?: (outcome: TorrentSaved) => void
  onReconnect: () => void
}): () => void {
  let source: EventSource
  let retry: number | undefined
  let interrupted = false
  const connect = () => {
    source = new EventSource("./api/events", { withCredentials: true })
    const listen = <T>(event: string, handler?: (payload: T) => void) => {
      if (!handler) return
      source.addEventListener(event, (message) => {
        try { handler(JSON.parse((message as MessageEvent<string>).data) as T) } catch { /* ignore malformed event */ }
      })
    }
    listen("library:tracks", handlers.onTracks)
    listen("library:moved", handlers.onMoved)
    listen("library:preferences", handlers.onPreferences)
    listen("torrent:progress", handlers.onTorrentProgress)
    listen("torrent:saved", handlers.onTorrentSaved)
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
