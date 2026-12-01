import type { Library, Preferences, Track } from "../shared/types"

export type AppMode = "desktop" | "remote" | "browser"
export type AuthStatus = { required: boolean; authenticated: boolean }

export const isDesktop = () => Boolean(window.desktop)

export function trackMediaUrl(track: Pick<Track, "id" | "url" | "source">): string | undefined {
  if (track.source === "youtube") return undefined
  if (track.url) return track.url
  return isDesktop() ? `playmio://track/${track.id}` : `./media/track/${track.id}`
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
