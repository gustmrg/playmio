import type { Library, Playlist, Preferences, PreferencesPatch, PreferencesUpdate, TagEdit } from "./types.ts"

const RECENT_LIMIT = 100

type TrackReferences = Pick<Preferences, "liked" | "recent" | "playlists" | "tagEdits">

const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((id, index) => id === b[index])
const samePlaylist = (a: Playlist, b: Playlist) => a.name === b.name && sameIds(a.trackIds, b.trackIds)
const sameTagEdit = (a: TagEdit, b: TagEdit) =>
  a.artist === b.artist && a.albumArtist === b.albumArtist && a.album === b.album && a.genre === b.genre && a.year === b.year

function diffIds(base: string[], next: string[]) {
  const before = new Set(base)
  const after = new Set(next)
  return { add: next.filter((id) => !before.has(id)), remove: base.filter((id) => !after.has(id)) }
}

// Playing a track only moves it to the front, so the longest tail of `next`
// still in the order of `base` is unchanged and everything before it was played.
function playedSince(base: string[], next: string[]) {
  let played = next.length
  for (let index = base.length - 1; index >= 0 && played > 0; index--) if (base[index] === next[played - 1]) played--
  return next.slice(0, played)
}

export function diffPreferences(base: Preferences, next: Preferences): PreferencesPatch {
  const patch: PreferencesPatch = {}
  const liked = diffIds(base.liked, next.liked)
  if (liked.add.length || liked.remove.length) patch.liked = liked
  const recent = playedSince(base.recent, next.recent)
  if (recent.length) patch.recent = recent

  const playlists = new Map(base.playlists.map((playlist) => [playlist.id, playlist]))
  const kept = new Set(next.playlists.map((playlist) => playlist.id))
  const changed = next.playlists.filter((playlist) => { const old = playlists.get(playlist.id); return !old || !samePlaylist(old, playlist) })
  const deleted = base.playlists.filter((playlist) => !kept.has(playlist.id)).map((playlist) => playlist.id)
  if (changed.length || deleted.length) patch.playlists = { set: changed, remove: deleted }

  const edits = new Map(Object.entries(base.tagEdits))
  const edited = Object.entries(next.tagEdits).filter(([id, edit]) => { const old = edits.get(id); return !old || !sameTagEdit(old, edit) })
  const restored = [...edits.keys()].filter((id) => !Object.hasOwn(next.tagEdits, id))
  if (edited.length || restored.length) patch.tagEdits = { set: Object.fromEntries(edited), remove: restored }

  if (base.volume !== next.volume) patch.volume = next.volume
  if (base.viewMode !== next.viewMode) patch.viewMode = next.viewMode
  if (base.discover !== next.discover) patch.discover = next.discover
  return patch
}

export function applyPreferencesPatch(current: Preferences, patch: PreferencesPatch): Preferences {
  const { liked, recent, playlists, tagEdits } = patch
  const next = preferencesOf(current)
  if (liked) {
    const removed = new Set(liked.remove)
    next.liked = [...new Set([...current.liked.filter((id) => !removed.has(id)), ...liked.add])]
  }
  if (recent) next.recent = [...new Set([...recent, ...current.recent])].slice(0, RECENT_LIMIT)
  if (playlists) {
    const merged = new Map(current.playlists.map((playlist) => [playlist.id, playlist]))
    for (const id of playlists.remove) merged.delete(id)
    for (const playlist of playlists.set) merged.set(playlist.id, playlist)
    next.playlists = [...merged.values()]
  }
  if (tagEdits) {
    const merged = new Map(Object.entries(current.tagEdits))
    for (const id of tagEdits.remove) merged.delete(id)
    for (const [id, edit] of Object.entries(tagEdits.set)) merged.set(id, edit)
    next.tagEdits = Object.fromEntries(merged)
  }
  if (patch.volume !== undefined) next.volume = patch.volume
  if (patch.viewMode !== undefined) next.viewMode = patch.viewMode
  if (patch.discover !== undefined) next.discover = patch.discover
  return next
}

// Points favorites, history, playlists, and tag edits at the new ids of
// files that were renamed or moved inside a watched folder.
export function remapTrackIds<T extends TrackReferences>(value: T, moved: Record<string, string>): T {
  const target = (id: string) => Object.hasOwn(moved, id) ? moved[id] : id
  const swap = (ids: string[]) => [...new Set(ids.map(target))]
  return {
    ...value,
    liked: swap(value.liked),
    recent: swap(value.recent),
    playlists: value.playlists.map((playlist) => ({ ...playlist, trackIds: swap(playlist.trackIds) })),
    tagEdits: Object.fromEntries(Object.entries(value.tagEdits).map(([id, edit]) => [target(id), edit])),
  }
}

const preferencesOf = ({ liked, recent, playlists, tagEdits, volume, viewMode, discover }: Preferences): Preferences =>
  ({ liked, recent, playlists, tagEdits, volume, viewMode, discover })

// Client side. `base` is the last state known to be stored (null until the
// library loads) and `sent` is what it becomes once the save in progress is
// confirmed. They live in the same value as the visible library so an update
// can never pair a new base with an old view, which would undo other clients'
// changes in the next patch.
export type ClientLibrary = Library & { base: Preferences | null; sent: Preferences | null }

const rebase = (from: Preferences, to: Preferences, onto: Preferences) => applyPreferencesPatch(onto, diffPreferences(from, to))

// Local edits that no save has carried yet, or null when there are none.
export function pendingPatch(value: ClientLibrary): PreferencesPatch | null {
  if (!value.base) return null
  const patch = diffPreferences(value.sent ?? value.base, value)
  return Object.keys(patch).length ? patch : null
}

export const saveStarted = (value: ClientLibrary, patch: PreferencesPatch): ClientLibrary =>
  value.base ? { ...value, sent: applyPreferencesPatch(value.base, patch) } : value

// A failed save goes back to being a pending edit.
export const saveFailed = (value: ClientLibrary): ClientLibrary => ({ ...value, sent: null })

export function saveFinished(value: ClientLibrary, revision: number): ClientLibrary {
  if (!value.base || !value.sent) return value
  if (revision > value.revision) return { ...value, base: value.sent, sent: null, revision }
  // An update that already includes this save arrived first, possibly with
  // later changes from other clients on top; keep those, while carrying
  // device-local and discover fields that PreferencesUpdate does not broadcast.
  const base: Preferences = {
    ...value.base,
    volume: value.sent.volume,
    viewMode: value.sent.viewMode,
    discover: value.sent.discover,
  }
  return { ...value, ...rebase(value.sent, value, base), base, sent: null }
}

// Takes the stored state and puts unsaved local edits back on top. Volume and
// view mode belong to each device, and updates do not carry them.
export function receivePreferences(value: ClientLibrary, update: PreferencesUpdate): ClientLibrary {
  if (!value.base || update.revision < value.revision) return value
  const { liked, recent, playlists, tagEdits, revision } = update
  const base = { ...value.base, liked, recent, playlists, tagEdits }
  const sent = value.sent && rebase(value.base, value.sent, base)
  return { ...value, ...rebase(value.sent ?? value.base, value, sent ?? base), base, sent, revision }
}

export function receiveLibrary(value: ClientLibrary, library: Library): ClientLibrary {
  if (!value.base) return { ...library, base: preferencesOf(library), sent: null }
  const { tracks, saveFolder, watchedFolders } = library
  return { ...receivePreferences(value, library), tracks, saveFolder, watchedFolders }
}

// Applies discover settings saved through the dedicated remote endpoint so
// they do not remain pending in the general preferences patch.
export function receiveDiscover(value: ClientLibrary, discover: Preferences["discover"], revision: number): ClientLibrary {
  if (!value.base) return { ...value, discover }
  const base = { ...value.base, discover }
  const sent = value.sent ? { ...value.sent, discover } : null
  return { ...value, discover, base, sent, revision: Math.max(value.revision, revision) }
}

export const receiveMoves = (value: ClientLibrary, moved: Record<string, string>): ClientLibrary => ({
  ...remapTrackIds(value, moved),
  base: value.base && remapTrackIds(value.base, moved),
  sent: value.sent && remapTrackIds(value.sent, moved),
})
