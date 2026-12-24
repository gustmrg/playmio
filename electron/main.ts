import { app, autoUpdater as nativeUpdater, BrowserWindow, ipcMain, dialog, powerSaveBlocker, protocol, safeStorage, shell } from "electron"
import type { IpcMainEvent, IpcMainInvokeEvent } from "electron"
import path from "node:path"
import os from "node:os"
import { pathToFileURL } from "node:url"
import type { EventChannels, InvokeArgs, InvokeChannel, InvokeResult, SendChannel } from "../shared/ipc.ts"
import type { Library } from "../shared/types.ts"
import { LocalLibrary, AUDIO_EXTENSIONS } from "./library.ts"
import type { SecretCodec } from "./library.ts"
import { audioResponse } from "./audio.ts"
import { parseYouTubeLinks, fetchVideos, createYouTubeResolver, resolveStream, COMPATIBLE_STREAM_FORMAT } from "./youtube.ts"
import type { YouTubeVideo } from "./youtube.ts"
import { searchDiscover, testDiscover, cleanDiscoverSettings, isIndexerUrl } from "./discover.ts"
import { TorrentEngine } from "./torrent.ts"
import { coverResponse } from "./metadata.ts"
import { LiveStreams, ffmpegAvailable, FFMPEG_MISSING } from "./live.ts"
import { FolderWatchers } from "./folders.ts"
import { autoUpdater, DebUpdater, PacmanUpdater, RpmUpdater } from "electron-updater"
import { UpdateService, relaunchAfterExit, resolveAutoInstallSupport } from "./updates.ts"
import { macToolPath } from "./tool-path.ts"
import { RemoteServerManager } from "./remote.ts"
import { TailscaleService, isAllowedTailscaleUrl } from "./tailscale.ts"

if (process.platform === "darwin") process.env.PATH = macToolPath(process.env.PATH, os.homedir())

// This file is bundled to dist-electron/main.cjs, next to preload.cjs.
const isDev = !app.isPackaged
const entryURL = isDev ? "http://127.0.0.1:5173/" : pathToFileURL(path.join(import.meta.dirname, "../dist/index.html")).href
// Both are created once the app is ready, before any handler can run.
let library: LocalLibrary
let engine: TorrentEngine
let watchers: FolderWatchers | undefined
let updates: UpdateService
let remote: RemoteServerManager | undefined
let ready: Promise<Library>
let operations: Promise<unknown> = Promise.resolve()
protocol.registerSchemesAsPrivileged([
  { scheme: "playmio", privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true } },
])

function trusted(event: IpcMainEvent | IpcMainInvokeEvent) {
  return event.senderFrame === event.sender.mainFrame && event.senderFrame.url === entryURL
}

// Library mutations run one at a time, whether they come from IPC or from
// background work such as a finished torrent save.
function enqueue<T>(action: () => T | Promise<T>): Promise<T> {
  const operation = operations.catch(() => {}).then(action)
  operations = operation
  return operation
}

// Handlers are typed by the shared IPC contract, so a handler whose result
// differs from what the renderer expects fails the typecheck.
type Handler<C extends InvokeChannel> = (win: BrowserWindow, ...args: InvokeArgs<C>) => InvokeResult<C> | Promise<InvokeResult<C>>

function register<C extends InvokeChannel>(channel: C, action: Handler<C>, queued: boolean) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!trusted(event)) throw new Error("Origem não autorizada.")
    await ready
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) throw new Error("Janela não encontrada.")
    const run = () => action(win, ...(args as InvokeArgs<C>))
    return queued ? enqueue(run) : run()
  })
}

function handle<C extends InvokeChannel>(channel: C, action: Handler<C>) {
  register(channel, action, true)
}

function broadcast<E extends keyof EventChannels>(channel: E, payload: EventChannels[E]) {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(channel, payload)
  }
  if (channel === "library:tracks") remote?.broadcast("library:tracks", payload as EventChannels["library:tracks"])
  else if (channel === "library:moved") remote?.broadcast("library:moved", payload as EventChannels["library:moved"])
}

// Discover and torrent calls stay outside the serialized library queue:
// metadata waits can take up to a minute and must not block library imports.
function handleConcurrent<C extends InvokeChannel>(channel: C, action: Handler<C>) {
  register(channel, action, false)
}

function isAllowedExternalUrl(raw: string) {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === "https:" && parsed.origin === "https://github.com" && parsed.pathname.startsWith("/gustmrg/playmio/")
  } catch { return false }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 820, minHeight: 600,
    show: false, frame: false, backgroundColor: "#131316", title: "Playmio",
    // Vite copies public/icon.png into dist; build resources are not included in app.asar.
    icon: path.join(import.meta.dirname, isDev ? "../build/icon.png" : "../dist/icon.png"),
    webPreferences: { preload: path.join(import.meta.dirname, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true },
  })
  win.once("ready-to-show", () => win.show())
  // On macOS, closing the window only hides it, so playback in the renderer
  // keeps going; the Dock icon brings it back and Cmd+Q quits.
  win.on("close", (event) => {
    if (process.platform !== "darwin" || quitRequested) return
    event.preventDefault()
    // A hidden full-screen window would leave an empty Space behind.
    if (win.isFullScreen()) {
      win.once("leave-full-screen", () => win.hide())
      win.setFullScreen(false)
    } else win.hide()
  })
  // Never spawn secondary Electron windows; open only allowlisted project docs in the system browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) void shell.openExternal(url)
    return { action: "deny" }
  })
  win.webContents.on("will-navigate", (event, url) => { if (url !== entryURL) event.preventDefault() })
  win.loadURL(entryURL)
}

const windowActions: [SendChannel, (win: BrowserWindow) => void][] = [
  ["window:minimize", (win) => win.minimize()],
  ["window:toggle-maximize", (win) => win.isMaximized() ? win.unmaximize() : win.maximize()],
  ["window:close", (win) => win.close()],
]
for (const [channel, action] of windowActions) {
  ipcMain.on(channel, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (trusted(event) && win) action(win)
  })
}

// Since Electron 43, dialogs without defaultPath always open in Downloads,
// so the library dialogs share the last folder the user picked from.
let lastDialogFolder = ""
const startIn = (name = "") => lastDialogFolder ? path.join(lastDialogFolder, name) : name || undefined
const rememberFolder = (folder: string) => { if (folder) lastDialogFolder = folder }

handle("library:load", () => library.snapshot())
handle("library:files", async (win) => {
  const selection = await dialog.showOpenDialog(win, { title: "Abrir músicas", defaultPath: startIn(), properties: ["openFile", "multiSelections"], filters: [{ name: "Áudio", extensions: AUDIO_EXTENSIONS }] })
  if (selection.canceled) return null
  rememberFolder(path.dirname(selection.filePaths[0]))
  return library.addFiles(selection.filePaths)
})
handle("library:folder", async (win) => {
  const selection = await dialog.showOpenDialog(win, { title: "Adicionar pasta de músicas", defaultPath: startIn(), properties: ["openDirectory"] })
  if (selection.canceled) return null
  // Start the next pick next to this folder, where sibling folders live.
  rememberFolder(path.dirname(selection.filePaths[0]))
  const result = await library.addFolder(selection.filePaths[0])
  watchers?.sync(library.watchedFolders)
  return result
})
handle("library:unwatch-folder", async (_win, folder) => {
  const folders = await library.unwatchFolder(String(folder))
  watchers?.sync(folders)
  return folders
})
handle("library:remove-missing", async () => {
  const result = await library.removeMissing()
  if (result.removed.length) {
    const update = library.preferencesUpdate()
    broadcast("library:tracks", result.tracks)
    broadcast("library:preferences", update)
    remote?.broadcast("library:preferences", update)
  }
  return result
})
handle("library:import-playlist", async (win) => {
  const selection = await dialog.showOpenDialog(win, { title: "Importar playlist local", defaultPath: startIn(), properties: ["openFile"], filters: [{ name: "Playlist UTF-8", extensions: ["m3u8", "m3u"] }] })
  if (selection.canceled) return null
  rememberFolder(path.dirname(selection.filePaths[0]))
  return library.importPlaylist(selection.filePaths[0])
})
handle("library:export-playlist", async (win, ids) => {
  const selection = await dialog.showSaveDialog(win, { title: "Exportar playlist", defaultPath: startIn("Playlist.m3u8"), filters: [{ name: "Playlist UTF-8", extensions: ["m3u8"] }] })
  if (selection.canceled || !selection.filePath) return false
  rememberFolder(path.dirname(selection.filePath))
  await library.exportPlaylist(selection.filePath, ids)
  return true
})
// The window is not sent its own save back: it may show favorites and history
// of torrent tracks, which exist only there and are not stored.
handle("library:preferences", async (_win, patch) => {
  const update = await library.patchPreferences(patch)
  remote?.broadcast("library:preferences", update)
  return update.revision
})
handle("library:save-folder", async (win) => {
  const selection = await dialog.showOpenDialog(win, { title: "Pasta para músicas salvas", defaultPath: library.saveFolderPath(), properties: ["openDirectory", "createDirectory"] })
  return selection.canceled ? null : library.setSaveFolder(selection.filePaths[0])
})

const lives = new LiveStreams()
const remoteLives = new LiveStreams()
const tailscale = new TailscaleService()
let ffmpegCheck: Promise<boolean> | undefined

// Shared by the resolve IPC and the playmio://live/ route. yt-dlp can
// take seconds, so this runs outside the library queue, and concurrent calls
// for one track share one run. `fresh` skips the cache, e.g. after a live's
// manifest expired.
const resolveYouTube = createYouTubeResolver({
  getTrack: (id) => library.tracks.get(id),
  onLiveChange: (id, isLive) => {
    void enqueue(async () => { if (await library.setLive(id, isLive)) broadcast("library:tracks", library.snapshot().tracks) }).catch(() => {})
  },
})

const resolveRemoteYouTube = createYouTubeResolver({
  getTrack: (id) => library.tracks.get(id),
  resolve: (url) => resolveStream(url, COMPATIBLE_STREAM_FORMAT),
  onLiveChange: (id, isLive) => {
    void enqueue(async () => { if (await library.setLive(id, isLive)) broadcast("library:tracks", library.snapshot().tracks) }).catch(() => {})
  },
})

// Fetching YouTube metadata via yt-dlp can take up to two minutes; keep it
// outside the library queue and serialize only the library mutation.
handleConcurrent("youtube:add", async (_win, text, name) => {
  const { targets } = parseYouTubeLinks(text)
  if (!targets.length) throw new Error("Nenhum link do YouTube válido foi encontrado no texto enviado.")
  const videos: YouTubeVideo[] = []
  let playlistTitle = ""
  for (const target of targets) {
    const result = await fetchVideos(target)
    if (!result.videos.length) continue
    videos.push(...result.videos)
    if (targets.length === 1 && target.kind === "playlist") playlistTitle = result.playlistTitle
  }
  if (!videos.length) throw new Error("Os links enviados não contêm vídeos disponíveis.")
  const finalName = String(name ?? "").trim().slice(0, 120) || playlistTitle
  return enqueue(() => library.addVideos(videos, finalName))
})

handleConcurrent("youtube:resolve", async (_win, id, fresh) => {
  // A URL that failed to play is resolved again, so updating yt-dlp takes
  // effect without restarting the app.
  const resolved = await resolveYouTube(id, fresh === true)
  // Lives play through ffmpeg; say so before the player asks for audio.
  if (resolved.isLive && !await (ffmpegCheck ??= ffmpegAvailable())) {
    ffmpegCheck = undefined
    throw new Error(FFMPEG_MISSING)
  }
  return resolved
})

// Session keys are the renderer's Date.now() values in playmio://live URLs.
const LIVE_SESSION = /^\d{1,16}$/
handleConcurrent("youtube:stop-live", (_win, session) => {
  if (typeof session !== "string" || !LIVE_SESSION.test(session)) throw new Error("Sessão de transmissão inválida.")
  lives.stop(session)
})

// Discover: search the user-configured Prowlarr or Torznab endpoint.
handleConcurrent("discover:search", (_win, query) => searchDiscover(library.preferences.discover, query))
handleConcurrent("discover:test", (_win, settings) => testDiscover(cleanDiscoverSettings(settings ?? library.preferences.discover)))

// Torrent streaming: expand shows the files inside a torrent; prepare
// registers the virtual track that playmio://track/<id> serves.
handleConcurrent("torrent:expand", (_win, source) => engine.expand(source))
handleConcurrent("torrent:prepare", async (_win, source, fileIndex) => {
  const prepared = await engine.prepare(source, fileIndex)
  return { ...prepared, url: `playmio://track/${prepared.id}` }
})
handleConcurrent("torrent:release", (_win, id) => { engine.release(id) })
handleConcurrent("torrent:stop-one", (_win, infoHash) => engine.stop(infoHash))
handleConcurrent("torrent:stop", (_win, includeSaves) => engine.stopAll({ includeSaves: includeSaves === true }))
// Save: keep the streamed files and add them to the library once complete.
handleConcurrent("torrent:save", (_win, source, fileIndexes) => engine.save(source, fileIndexes, library.saveFolderPath()))
handleConcurrent("torrent:save-track", (_win, id) => engine.saveTrack(id, library.saveFolderPath()))

const RELEASES_URL = "https://github.com/gustmrg/playmio/releases/latest"

// deb, rpm, and pacman updates install through pkexec, which cannot raise
// privileges from a process started by `app.relaunch()` (see relaunchAfterExit).
function installsThroughPackageManager() {
  return autoUpdater instanceof DebUpdater || autoUpdater instanceof RpmUpdater || autoUpdater instanceof PacmanUpdater
}

// Updates talk to GitHub and stay outside the library queue.
handleConcurrent("update:state", () => updates.state)
handleConcurrent("update:check", () => updates.check())
handleConcurrent("update:download", () => updates.download())
handleConcurrent("update:install", () => updates.install())
handleConcurrent("update:release-notes", () => shell.openExternal(RELEASES_URL))
handleConcurrent("remote:state", () => {
  if (!remote) throw new Error("Servidor remoto ainda não inicializado.")
  return remote.state()
})
handleConcurrent("remote:update", (_win, update) => {
  if (!remote) throw new Error("Servidor remoto ainda não inicializado.")
  return remote.update(update)
})
handleConcurrent("remote:clear-cache", () => {
  if (!remote) throw new Error("Servidor remoto ainda não inicializado.")
  return remote.clearCache()
})
handleConcurrent("remote:tailscale-status", async () => {
  if (!remote) throw new Error("Servidor remoto ainda não inicializado.")
  const current = await remote.state()
  return tailscale.status(current.port)
})
handleConcurrent("remote:tailscale-enable", async () => {
  if (!remote) throw new Error("Servidor remoto ainda não inicializado.")
  const current = await remote.state()
  if (!current.running) throw new Error("Ative o servidor de acesso remoto antes de publicar no Tailscale.")
  return tailscale.enableServe(current.port)
})
handleConcurrent("remote:tailscale-disable", async () => {
  if (!remote) throw new Error("Servidor remoto ainda não inicializado.")
  const current = await remote.state()
  return tailscale.disableServe(current.port)
})
handleConcurrent("remote:tailscale-open-url", async (_win, url) => {
  if (typeof url !== "string" || !isAllowedTailscaleUrl(url)) throw new Error("Endereço do Tailscale não autorizado.")
  await shell.openExternal(url)
})

// Watched folders report changes from outside the app; reconciling them is a
// library mutation, so it goes through the queue like any import.
function reconcileFolders(scopes: string[]) {
  return enqueue(async () => {
    const { changed, moved } = await library.reconcile(scopes)
    if (!changed) return
    if (Object.keys(moved).length) broadcast("library:moved", moved)
    broadcast("library:tracks", library.snapshot().tracks)
  }).catch((error: Error) => console.error("Unable to update watched folders:", error.message))
}

function defaultSaveFolder() {
  let music: string
  try { music = app.getPath("music") } catch { music = path.join(app.getPath("home"), "Music") }
  return path.join(music, "Playmio")
}

const ENCRYPTED_SECRET_PREFIX = "enc:v1:"

// Encrypts indexer API keys with the OS keychain when available; legacy
// plaintext values load transparently and are encrypted on the next save.
function createSecretCodec(): SecretCodec | undefined {
  if (!safeStorage.isEncryptionAvailable()) return undefined
  return {
    encrypt: (plain) => plain ? `${ENCRYPTED_SECRET_PREFIX}${safeStorage.encryptString(plain).toString("base64")}` : "",
    decrypt: (value) => {
      if (!value.startsWith(ENCRYPTED_SECRET_PREFIX)) return value
      try { return safeStorage.decryptString(Buffer.from(value.slice(ENCRYPTED_SECRET_PREFIX.length), "base64")) }
      catch { return "" }
    },
  }
}

app.whenReady().then(async () => {
  const userData = app.getPath("userData")
  const coversDir = path.join(userData, "covers")
  const secretCodec = createSecretCodec()
  library = new LocalLibrary(path.join(userData, "local-library.json"), { defaultSaveFolder: defaultSaveFolder(), coversDir, secretCodec })
  ready = library.load()
  // Keep a corrupt library intact and report the failure through the UI.
  ready.catch((error: Error) => console.error("Unable to load local library:", error.message))
  // Tracks imported before tag support get their tags in the background;
  // afterwards, remove cached cover files that no track references anymore.
  ready.then(() => library.scanPending((tracks) => broadcast("library:tracks", tracks)))
    .then(() => enqueue(() => library.pruneCovers()))
    .catch((error: Error) => console.error("Unable to read track tags:", error.message))
  // Watch first, then catch up on what changed while the app was closed, so
  // nothing falls between the two.
  watchers = new FolderWatchers({ onChange: (_folder, scopes) => void reconcileFolders(scopes) })
  ready.then(() => {
    watchers?.sync(library.watchedFolders)
    return reconcileFolders(library.watchedFolders)
  }).catch(() => { /* a library that failed to load is reported above */ })
  // Download links are fetched only from the configured indexer's origin.
  engine = new TorrentEngine({ cachePath: path.join(app.getPath("userData"), "torrent-cache"), allowUrl: (url) => isIndexerUrl(library.preferences.discover, url) })
  engine.onProgress = (snapshot) => broadcast("torrent:progress", snapshot)
  engine.onSaved = ({ name, paths, failed, cancelled }) => {
    const summary = { name, saved: paths.length, failed, cancelled }
    enqueue(async () => {
      await ready
      broadcast("torrent:saved", { ...summary, result: paths.length ? await library.addFiles(paths) : null })
    }).catch((error: unknown) => broadcast("torrent:saved", { ...summary, result: null, error: error instanceof Error ? error.message : String(error) }))
  }
  // Stream-only posture: nothing from a previous session is ever seeded again.
  engine.resetCache().catch(() => {})
  protocol.handle("playmio", async (request) => {
    try {
      await ready
      const url = new URL(request.url)
      if (url.hostname === "cover") return coverResponse(url, coversDir)
      if (url.hostname === "live") {
        const id = url.pathname.slice(1)
        if (!/^[a-f0-9]{64}$/.test(id) || request.method !== "GET") return new Response(null, { status: 403 })
        if (library.tracks.get(id)?.source !== "youtube") return new Response(null, { status: 404 })
        const session = url.searchParams.get("session")
        return lives.open((fresh) => resolveYouTube(id, fresh), request.signal, session && LIVE_SESSION.test(session) ? session : undefined)
      }
      return audioResponse(request, library, engine)
    } catch { return new Response(null, { status: 404 }) }
  })
  updates = new UpdateService({
    updater: autoUpdater,
    current: app.getVersion(),
    enabled: app.isPackaged,
    autoInstall: app.isPackaged && await resolveAutoInstallSupport(process.platform, process.execPath),
    relaunchAfterInstall: installsThroughPackageManager() ? () => relaunchAfterExit(process.pid, process.execPath, process.argv.slice(1)) : undefined,
    onChange: (state) => broadcast("update:state", state),
  })
  remote = new RemoteServerManager({
    dataDir: userData,
    coversDir,
    staticDir: path.join(import.meta.dirname, "../dist"),
    library,
    enqueue,
    secretCodec,
    powerSaveBlocker: {
      start: () => powerSaveBlocker.start("prevent-app-suspension"),
      stop: (id) => powerSaveBlocker.stop(id),
      isStarted: (id) => powerSaveBlocker.isStarted(id),
    },
    youtube: { resolve: resolveRemoteYouTube, lives: remoteLives },
    onPreferencesSaved: (update) => broadcast("library:preferences", update),
    onChange: (state) => broadcast("remote:state", state),
  })
  ready.then(() => remote?.load()).catch((error: Error) => console.error("Unable to start remote server:", error.message))
  createWindow()
  app.on("activate", () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (win) win.show()
    else createWindow()
  })
})

// Set once quitting starts, so windows close instead of hiding. Installing an
// update on macOS closes the windows before "before-quit" is emitted.
let quitRequested = false
if (process.platform === "darwin") nativeUpdater.on("before-quit-for-update", () => { quitRequested = true })
let quitting = false
app.on("before-quit", (event) => {
  quitRequested = true
  if (quitting) return
  event.preventDefault()
  // Destroying the engine cancels pending saves, which may still queue
  // library imports for files already copied; drain the queue once more.
  lives.stopAll()
  remoteLives.stopAll()
  watchers?.close()
  operations.catch(() => {}).then(() => remote?.close()).catch(() => {})
    .then(() => engine?.destroy()).catch(() => {})
    .then(() => operations).catch(() => {}).then(() => library?.writes).catch(() => {})
    .finally(() => { quitting = true; app.quit() })
})
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit() })
