import type {
  DiscoverResult, DiscoverSettings, DiscoverTest, ImportResult, Library, MissingRemoved, PreferencesPatch, PreferencesUpdate, PreparedTorrentTrack,
  RemoteAccessState, RemoteAccessUpdate, SaveStarted, TailscaleStatus, TorrentExpansion, TorrentProgress, TorrentSaved, Track, UpdateState, YouTubeResolved,
} from "./types.ts"

// The single IPC contract. electron/main.ts registers handlers against it,
// electron/preload.ts exposes it as window.desktop, and the renderer reads
// window.desktop through DesktopApi, so a mismatch fails `npm run typecheck`.
// Arguments arrive from the renderer and are still validated at runtime.

// ipcRenderer.invoke → ipcMain.handle, with a reply.
export interface InvokeChannels {
  "library:load": { args: []; result: Library }
  "library:files": { args: []; result: ImportResult | null }
  "library:folder": { args: []; result: ImportResult | null }
  "library:import-playlist": { args: []; result: ImportResult | null }
  "library:export-playlist": { args: [ids: string[]]; result: boolean }
  // Applies what the window changed and returns the resulting revision.
  "library:preferences": { args: [patch: PreferencesPatch]; result: number }
  "library:save-folder": { args: []; result: string | null }
  // Stops watching a folder; its tracks stay. Returns the watched folders.
  "library:unwatch-folder": { args: [folder: string]; result: string[] }
  // Removes tracks whose files left a watched folder; files are not touched.
  "library:remove-missing": { args: []; result: MissingRemoved }
  "youtube:add": { args: [text: string, name?: string]; result: ImportResult }
  // fresh skips the cached stream URL, e.g. after it failed to play.
  "youtube:resolve": { args: [id: string, fresh?: boolean]; result: YouTubeResolved }
  // Ends the live stream opened with this ?session= value when the player
  // pauses; the <audio> element keeps its source (see LiveStreams.stop).
  "youtube:stop-live": { args: [session: string]; result: void }
  "discover:search": { args: [query: string]; result: { results: DiscoverResult[] } }
  "discover:test": { args: [settings: DiscoverSettings]; result: DiscoverTest }
  "torrent:expand": { args: [source: string]; result: TorrentExpansion }
  "torrent:prepare": { args: [source: string, fileIndex: number]; result: PreparedTorrentTrack }
  "torrent:release": { args: [id: string]; result: void }
  "torrent:stop-one": { args: [infoHash: string]; result: void }
  "torrent:stop": { args: [includeSaves: boolean]; result: void }
  "torrent:save": { args: [source: string, fileIndexes: number[]]; result: SaveStarted }
  "torrent:save-track": { args: [id: string]; result: SaveStarted }
  // Updates act on the release the main process found; the renderer never
  // sends a URL or a path.
  "update:state": { args: []; result: UpdateState }
  "update:check": { args: []; result: void }
  "update:download": { args: []; result: void }
  "update:install": { args: []; result: void }
  "update:release-notes": { args: []; result: void }
  // Embedded HTTP server for remote/mobile access. Passwords stay in the main
  // process and are never returned to the renderer or stored in library.json.
  "remote:state": { args: []; result: RemoteAccessState }
  "remote:update": { args: [update: RemoteAccessUpdate]; result: RemoteAccessState }
  "remote:clear-cache": { args: []; result: RemoteAccessState }
  // One-click Tailscale Serve management from the Settings UI. The main
  // process runs fixed argument arrays via execFile against its own port.
  "remote:tailscale-status": { args: []; result: TailscaleStatus }
  "remote:tailscale-enable": { args: []; result: TailscaleStatus }
  "remote:tailscale-disable": { args: []; result: TailscaleStatus }
  "remote:tailscale-open-url": { args: [url: string]; result: void }
}

// ipcRenderer.send → ipcMain.on, fire and forget.
export type SendChannel = "window:minimize" | "window:toggle-maximize" | "window:close"

// webContents.send → ipcRenderer.on, pushed by the main process.
export interface EventChannels {
  "library:tracks": Track[]
  // Old track id → new track id for files renamed or moved inside watched
  // folders, so favorites, playlists, and tag edits follow them.
  "library:moved": Record<string, string>
  // Pushed when favorites, history, playlists, or tag edits change outside the
  // window: a remote client saved them or missing tracks were removed.
  "library:preferences": PreferencesUpdate
  "torrent:progress": TorrentProgress[]
  "torrent:saved": TorrentSaved
  "update:state": UpdateState
  "remote:state": RemoteAccessState
}

export type InvokeChannel = keyof InvokeChannels
export type InvokeArgs<C extends InvokeChannel> = InvokeChannels[C]["args"]
export type InvokeResult<C extends InvokeChannel> = InvokeChannels[C]["result"]

type Invoke<C extends InvokeChannel> = (...args: InvokeArgs<C>) => Promise<InvokeResult<C>>
type Subscribe<E extends keyof EventChannels> = (listener: (payload: EventChannels[E]) => void) => () => void

export interface DesktopApi {
  platform: string
  minimize: () => void
  toggleMaximize: () => void
  close: () => void
  loadLibrary: Invoke<"library:load">
  openFiles: Invoke<"library:files">
  openFolder: Invoke<"library:folder">
  importPlaylist: Invoke<"library:import-playlist">
  exportPlaylist: Invoke<"library:export-playlist">
  savePreferences: Invoke<"library:preferences">
  chooseSaveFolder: Invoke<"library:save-folder">
  unwatchFolder: Invoke<"library:unwatch-folder">
  removeMissing: Invoke<"library:remove-missing">
  addYoutube: Invoke<"youtube:add">
  resolveYoutube: Invoke<"youtube:resolve">
  stopLive: Invoke<"youtube:stop-live">
  searchDiscover: Invoke<"discover:search">
  testDiscover: Invoke<"discover:test">
  expandTorrent: Invoke<"torrent:expand">
  prepareTorrent: Invoke<"torrent:prepare">
  releaseTorrent: Invoke<"torrent:release">
  stopTorrent: Invoke<"torrent:stop-one">
  stopTorrents: (includeSaves?: boolean) => Promise<InvokeResult<"torrent:stop">>
  saveTorrent: Invoke<"torrent:save">
  saveTorrentTrack: Invoke<"torrent:save-track">
  onTorrentSaved: Subscribe<"torrent:saved">
  onLibraryTracks: Subscribe<"library:tracks">
  onLibraryMoved: Subscribe<"library:moved">
  onLibraryPreferences: Subscribe<"library:preferences">
  onTorrentProgress: Subscribe<"torrent:progress">
  updateState: Invoke<"update:state">
  checkForUpdate: Invoke<"update:check">
  downloadUpdate: Invoke<"update:download">
  installUpdate: Invoke<"update:install">
  openReleaseNotes: Invoke<"update:release-notes">
  onUpdateState: Subscribe<"update:state">
  remoteState: Invoke<"remote:state">
  updateRemote: Invoke<"remote:update">
  clearTranscodeCache: Invoke<"remote:clear-cache">
  onRemoteState: Subscribe<"remote:state">
  tailscaleStatus: Invoke<"remote:tailscale-status">
  enableTailscaleServe: Invoke<"remote:tailscale-enable">
  disableTailscaleServe: Invoke<"remote:tailscale-disable">
  openTailscaleUrl: Invoke<"remote:tailscale-open-url">
}
