// Data shared by the main process, the preload, and the renderer. Values
// crossing IPC must be structured-cloneable, so these are plain data only.

export type TrackTags = { artist?: string; albumArtist?: string; album?: string; genre?: string; year?: number; trackNo?: number; discNo?: number; duration?: number; cover?: string }
export type TrackSource = "youtube" | "torrent"
// size and modifiedAt record the file as last read, so watched folders can
// tell changed files from unchanged ones. missing marks a file that left a
// watched folder; the track stays until the user removes it.
export type Track = TrackTags & { id: string; path: string; title: string; folder: string; format: string; url?: string; source?: TrackSource; isLive?: boolean; infoHash?: string; addedAt?: number; scanned?: boolean; size?: number; modifiedAt?: number; missing?: boolean }
// In-app tag overrides; files are never modified. "" (or year 0) clears a field.
export type TagEdit = { artist?: string; albumArtist?: string; album?: string; genre?: string; year?: number }
export type Playlist = { id: string; name: string; trackIds: string[] }

export type DiscoverProvider = "prowlarr" | "torznab"
export type DiscoverConnection = { url: string; apiKey: string; categories: string }
// Top-level fields are the active provider's; profiles keep each provider's own.
export type DiscoverSettings = DiscoverConnection & { provider: DiscoverProvider; profiles: Partial<Record<DiscoverProvider, DiscoverConnection>>; noticeAccepted: boolean }
export type DiscoverResult = { title: string; artist: string; album: string; year: string; format: string; display: string; size: number; seeders: number; indexer: string; publishedAt: string; source: string }
export type DiscoverTest = { ok: true; hint: string }

export type Preferences = { liked: string[]; recent: string[]; playlists: Playlist[]; volume: number; viewMode: "list" | "grid"; discover: DiscoverSettings; tagEdits: Record<string, TagEdit> }
// What a client changed since the state it last synced, applied by the writer
// to the current preferences. Deletions are explicit, recent lists the ids to
// move to the front, and set replaces a whole playlist or track edit.
export type PreferencesPatch = {
  liked?: { add: string[]; remove: string[] }
  recent?: string[]
  playlists?: { set: Playlist[]; remove: string[] }
  tagEdits?: { set: Record<string, TagEdit>; remove: string[] }
  volume?: number
  viewMode?: Preferences["viewMode"]
  discover?: DiscoverSettings
}
// Preferences pushed to clients. Volume and view mode belong to each device,
// and discover holds the indexer API key, so none of them is included.
export type PreferencesUpdate = Pick<Preferences, "liked" | "recent" | "playlists" | "tagEdits"> & { revision: number }
// watchedFolders are the folders added with "Adicionar pasta", kept in sync
// with the disk by the main process. revision grows with every library write
// and restarts with the process; clients use it to discard late updates.
export type Library = Preferences & { tracks: Track[]; saveFolder: string; watchedFolders: string[]; revision: number }
export type ImportResult = { tracks: Track[]; imported: string[]; skipped: number; playlist?: Playlist; watchedFolders?: string[] }
export type MissingRemoved = { tracks: Track[]; removed: string[] }

export type TorrentFile = { index: number; name: string; length: number; isAudio: boolean }
export type TorrentExpansion = { infoHash: string; name: string; files: TorrentFile[] }
export type PreparedTorrentTrack = { id: string; infoHash: string; name: string; fileName: string; length: number; url: string }
export type SaveProgress = { files: number; done: number; progress: number }
export type TorrentProgress = { infoHash: string; name: string; progress: number; peers: number; speed: number; saving?: SaveProgress }
export type SaveStarted = { infoHash: string; name: string; queued: number; pending: number }
export type TorrentSaved = { name: string; saved: number; failed: number; cancelled: boolean; result: ImportResult | null; error?: string }

export type YouTubeResolved = { url: string; isLive: boolean }

export type AudioQuality = "original" | "high" | "mobile"
export type TranscodeCacheStats = { bytes: number; files: number; maxBytes: number }

export type RemoteAccessSettings = {
  enabled: boolean
  port: number
  bindLan: boolean
  preventSleep: boolean
  transcodeMaxMb: number
  passwordSet: boolean
}
export type RemoteAccessUpdate = {
  enabled: boolean
  port: number
  bindLan: boolean
  preventSleep: boolean
  transcodeMaxMb: number
  // Omit to keep the current password; send a new string to replace it.
  password?: string
}
export type RemoteAccessState = {
  settings: RemoteAccessSettings
  running: boolean
  host: string
  port: number
  urls: string[]
  tailscaleCommand: string
  preventingSleep: boolean
  ffmpegAvailable: boolean
  cache: TranscodeCacheStats
  error?: string
}

export type TailscaleStatus = {
  installed: boolean
  running: boolean
  backendState: string
  dnsName?: string
  httpsUrl?: string
  servingPort?: number
  servingTarget?: string
  needsHttpsCert?: boolean
  actionUrl?: string
  operatorHint?: string
  error?: string
}

// The main process owns the update state, so a download keeps going and stays
// visible when the settings dialog closes. `current` is the installed version.
export type UpdateStatus =
  // Development builds have no update feed.
  | { status: "unsupported" }
  | { status: "idle" }
  | { status: "checking" }
  | { status: "current" }
  | { status: "failed"; message: string }
  // error reports a failed download, which can be retried.
  | { status: "available"; version: string; error?: string }
  // The macOS build is unsigned, so it cannot install updates in place.
  | { status: "manual"; version: string }
  | { status: "downloading"; version: string; percent: number }
  | { status: "downloaded"; version: string }
  | { status: "installing"; version: string }
export type UpdateState = UpdateStatus & { current: string }
