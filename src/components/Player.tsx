import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react"
import { Dialog } from "@base-ui/react/dialog"
import { ChevronDown, Download, Heart, ListMusic, Pause, Play, Plus, Repeat, Repeat1, Shuffle, SkipBack, SkipForward, Trash2, Volume2, VolumeX, X } from "lucide-react"
import { coverUrl, errorMessage, formatTime, trackArtist, type AudioQuality, type Track } from "@/library"
import { trackMediaUrl } from "@/api"
import { Button } from "@/components/ui/button"
import { Slider } from "@/components/ui/slider"
import { Cover } from "@/components/Cover"
import { YT_DLP_UPDATE_HINT } from "../../shared/messages"

export type PlayMode = "order" | "repeat" | "one" | "shuffle"
const modes: PlayMode[] = ["order", "repeat", "one", "shuffle"]
const labels = { order: "Em ordem", repeat: "Repetir fila", one: "Repetir música", shuffle: "Aleatório" }
const qualities: { value: AudioQuality; short: string; label: string }[] = [
  { value: "mobile", short: "128k", label: "Móvel (128k)" },
  { value: "high", short: "192k", label: "Alta (192k)" },
  { value: "original", short: "Original", label: "Original" },
]
// A live or remote mobile stream that drops is reopened this many times before giving up.
const LIVE_RETRIES = 3
const REMOTE_RETRIES = 3

export type PlayerControls = { toggle: () => void }

export type PlayerQueue = {
  tracks: Track[]
  onPlay: (id: string) => void
  onRemove: (id: string) => void
  onClear: () => void
  onSaveAsPlaylist: () => void
}

type Props = {
  ref?: Ref<PlayerControls>; onPlayingChange: (playing: boolean) => void
  track: Track | undefined; request: number; liked: boolean; volume: number; mode: PlayMode; torrentStatus?: { progress: number; peers: number }
  remoteQuality?: AudioQuality; onRemoteQuality?: (quality: AudioQuality) => void
  queue?: PlayerQueue
  onVolume: (value: number) => void; onMode: (mode: PlayMode) => void; onLike: () => void
  onNext: (ended?: boolean) => void; onPrevious: () => void; onQueue: () => void
  onStarted: (id: string) => void; onError: (message: string) => void; onSave?: () => void
}

export function Player({ ref, onPlayingChange, track, request, liked, volume, mode, torrentStatus, remoteQuality, onRemoteQuality, queue, onVolume, onMode, onLike, onNext, onPrevious, onQueue, onStarted, onError, onSave }: Props) {
  const audio = useRef<HTMLAudioElement>(null)
  const [playing, setPlaying] = useState(false)
  const [progress, setProgress] = useState(0)
  const [duration, setDuration] = useState(0)
  const [bufferedEnd, setBufferedEnd] = useState(0)
  const [resolving, setResolving] = useState(false)
  const [buffering, setBuffering] = useState(false)
  // Lives have no duration and never end; they stream from the main
  // process through ffmpeg at playmio://live/<id>.
  const [live, setLive] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [nowPlayingOpen, setNowPlayingOpen] = useState(false)
  const [showQueue, setShowQueue] = useState(false)
  const activeQueueRow = useRef<HTMLDivElement>(null)
  const retries = useRef(0)
  // The ?session= of the open live request, and whether the user paused it.
  const liveSession = useRef<string | null>(null)
  const livePaused = useRef(false)
  const retryTimer = useRef<number | undefined>(undefined)
  const resumeAt = useRef<number | null>(null)
  const remoteRetries = useRef(0)
  const remoteRetryTimer = useRef<number | undefined>(undefined)
  // Remember the last non-zero volume so unmuting restores it.
  const lastVolume = useRef(volume > 0 ? volume : 0.7)
  if (volume > 0) lastVolume.current = volume
  const toggleMute = () => onVolume(volume === 0 ? lastVolume.current : 0)
  // A YouTube track whose stream failed; its next play asks yt-dlp for a new
  // URL instead of the cached one.
  const failedStream = useRef<string | undefined>(undefined)
  // Bumped to resolve the current YouTube track again after it failed.
  const [reload, setReload] = useState(0)
  const isYouTube = track?.source === "youtube"
  const isDesktopYouTube = isYouTube && Boolean(window.desktop)
  const isRemoteLive = isYouTube && !window.desktop && Boolean(track?.isLive)
  const isTorrent = track?.source === "torrent"
  const source = track ? trackMediaUrl(track, remoteQuality ?? "original") : undefined
  const isRemoteStream = Boolean(!window.desktop && !isTorrent && !isRemoteLive && source?.startsWith("./media/"))
  const trackId = track?.id
  const lastTrackId = useRef<string | undefined>(undefined)
  const selectQuality = (next: AudioQuality) => {
    if (!onRemoteQuality || next === remoteQuality) return
    const element = audio.current
    if (element && Number.isFinite(element.currentTime) && element.currentTime > 0 && !live) {
      resumeAt.current = element.currentTime
    }
    onRemoteQuality(next)
  }
  const currentQuality = qualities.find((item) => item.value === (remoteQuality ?? "original")) ?? qualities[2]!
  const subtitle = isTorrent
    ? buffering ? "Buscando na rede…" : `Torrent · ${Math.round((torrentStatus?.progress ?? 0) * 100)}% · ${torrentStatus?.peers ?? 0} par(es)`
    : [track && trackArtist(track), track?.album].filter(Boolean).join(" · ") || track?.format

  const toggleQueueView = () => {
    if (queue) setShowQueue((open) => !open)
    else { setNowPlayingOpen(false); onQueue() }
  }
  useEffect(() => {
    if (!track) setShowQueue(false)
  }, [track])
  useEffect(() => {
    if (nowPlayingOpen && showQueue) activeQueueRow.current?.scrollIntoView({ block: "nearest" })
  }, [nowPlayingOpen, showQueue])

  // Every (re)open is a new request, so playback starts at the live edge and
  // the main process replaces the previous ffmpeg.
  const openLive = (id: string) => {
    const element = audio.current
    if (!element) return
    window.clearTimeout(retryTimer.current)
    setConnecting(true)
    setProgress(0)
    setBufferedEnd(0)
    const session = String(Date.now())
    liveSession.current = session
    livePaused.current = false
    element.src = window.desktop ? `playmio://live/${id}?session=${session}` : `./media/live/${id}?session=${session}`
    element.load()
    void element.play().catch(() => { /* failures arrive as error events */ })
  }

  // Pausing a live stops ffmpeg and ends the request; resuming opens a new
  // one at the live edge. On desktop the element keeps its source and the
  // main process stops the session: removing the source drops the OS media
  // session (macOS Now Playing, MPRIS, SMTC), and headphones or media keys
  // could no longer resume playback. The remote server has no stop route, so
  // browser mode still drops the request by removing the source.
  const stopLive = () => {
    const element = audio.current
    if (!element) return
    window.clearTimeout(retryTimer.current)
    setConnecting(false)
    setPlaying(false)
    livePaused.current = true
    element.pause()
    const session = liveSession.current
    if (window.desktop) {
      if (session) void window.desktop.stopLive(session).catch(() => { /* the request ends with the next source anyway */ })
      return
    }
    element.removeAttribute("src")
    element.load()
  }

  const reconnectLive = () => {
    if (!trackId) return
    if (retries.current >= LIVE_RETRIES) {
      setConnecting(false)
      setPlaying(false)
      onError(`A transmissão de “${track?.title ?? "YouTube"}” caiu e não voltou. Ela pode ter terminado; toque de novo para tentar.`)
      return
    }
    retries.current++
    setConnecting(true)
    retryTimer.current = window.setTimeout(() => openLive(trackId), 1000 * retries.current)
  }

  const retryRemoteStream = () => {
    const element = audio.current
    if (!element || !source || remoteRetries.current >= REMOTE_RETRIES) return false
    const position = Number.isFinite(element.currentTime) && element.currentTime > 0 ? element.currentTime : 0
    resumeAt.current = position
    remoteRetries.current++
    setBuffering(true)
    window.clearTimeout(remoteRetryTimer.current)
    remoteRetryTimer.current = window.setTimeout(() => {
      element.src = source
      element.load()
      void element.play().catch(() => { /* failures arrive as error events */ })
    }, 1000 * remoteRetries.current)
    return true
  }

  const play = () => {
    const element = audio.current
    if (!element) return
    // A paused or dropped live's stream has ended; resuming always reopens it.
    if (live && trackId) {
      if (!playing && !connecting) { retries.current = 0; openLive(trackId) }
      return
    }
    // The failed URL would fail again; ask yt-dlp for a new one.
    if (isDesktopYouTube && trackId && failedStream.current === trackId) { setReload((value) => value + 1); return }
    void element.play().catch((error: DOMException) => {
      if (error.name === "AbortError") return
      if (isDesktopYouTube) failedStream.current = trackId
      onError(isYouTube ? `Não foi possível reproduzir o stream. Toque de novo para buscar o áudio outra vez. ${YT_DLP_UPDATE_HINT}` : "Não foi possível reproduzir. Verifique se o arquivo existe e se o formato é compatível.")
    })
  }

  const pause = () => {
    if (live) stopLive()
    else audio.current?.pause()
  }

  useImperativeHandle(ref, () => ({ toggle: () => { if (resolving) return; if (playing || connecting) pause(); else play() } }))
  useEffect(() => { onPlayingChange(playing || connecting) }, [playing, connecting, onPlayingChange])

  useEffect(() => {
    const element = audio.current
    if (!element) return
    const sameTrack = lastTrackId.current === trackId
    lastTrackId.current = trackId
    setPlaying(false)
    if (!sameTrack) {
      setProgress(0)
      setDuration(0)
      setBufferedEnd(0)
      resumeAt.current = null
    }
    setLive(false)
    setConnecting(false)
    liveSession.current = null
    livePaused.current = false
    retries.current = 0
    remoteRetries.current = 0
    window.clearTimeout(retryTimer.current)
    window.clearTimeout(remoteRetryTimer.current)
    if (!trackId) { setNowPlayingOpen(false); element.pause(); element.removeAttribute("src"); element.load(); return }
    let active = true
    const start = (src: string) => {
      if (isRemoteStream) setBuffering(true)
      element.src = src
      element.load()
      void element.play().catch((error: DOMException) => {
        if (!active || error.name === "AbortError") return
        setBuffering(false)
        if (isYouTube) failedStream.current = trackId
        onError(isYouTube ? `Não foi possível reproduzir o stream deste vídeo. Ele pode estar indisponível. ${YT_DLP_UPDATE_HINT}` : "Não foi possível reproduzir. Verifique se o arquivo existe e se o formato é compatível.")
      })
    }
    if (isDesktopYouTube) {
      setResolving(true)
      const fresh = failedStream.current === trackId
      failedStream.current = undefined
      window.desktop?.resolveYoutube(trackId, fresh).then(({ url, isLive }) => {
        if (!active) return
        setResolving(false)
        setLive(isLive)
        if (isLive) openLive(trackId)
        else start(url)
      }).catch((error: unknown) => {
        if (!active) return
        setResolving(false)
        // The main process explains known cases: no ffmpeg, a scheduled or
        // ended live, private or region-blocked videos.
        onError(errorMessage(error, `Não foi possível obter o áudio deste vídeo do YouTube. Ele pode estar indisponível ou o yt-dlp não está instalado. ${YT_DLP_UPDATE_HINT}`))
      })
    } else if (isRemoteLive) {
      setLive(true)
      openLive(trackId)
    } else if (source) start(source)
    return () => {
      active = false
      window.clearTimeout(retryTimer.current)
      window.clearTimeout(remoteRetryTimer.current)
      element.pause()
    }
    // openLive only touches refs and state setters, so it is not a dependency.
  }, [trackId, source, isDesktopYouTube, isRemoteLive, isYouTube, request, reload, onError])

  useEffect(() => { if (audio.current) audio.current.volume = volume }, [volume])

  // Keep latest callbacks accessible to MediaSession and keyboard listeners
  // without re-registering them on every render.
  const actionsRef = useRef({ play, pause, toggleMute, onNext, onPrevious, track, playing, connecting, resolving, live, duration })
  actionsRef.current = { play, pause, toggleMute, onNext, onPrevious, track, playing, connecting, resolving, live, duration }

  // OS media keys and now-playing overlay (Windows SMTC, macOS Now Playing, MPRIS).
  useEffect(() => {
    if (!("mediaSession" in navigator)) return
    const session = navigator.mediaSession
    if (!track) {
      session.metadata = null
      session.playbackState = "none"
      return
    }
    const artwork = coverUrl(track)
    session.metadata = new MediaMetadata({
      title: track.title,
      artist: trackArtist(track),
      album: track.album ?? "",
      artwork: artwork ? [{ src: artwork }] : [],
    })
    session.playbackState = playing || connecting ? "playing" : "paused"
  }, [track, playing, connecting])

  useEffect(() => {
    if (!("mediaSession" in navigator)) return
    const session = navigator.mediaSession
    const safeSet = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try { session.setActionHandler(action, handler) } catch { /* unsupported action */ }
    }
    safeSet("play", () => { if (!actionsRef.current.resolving) actionsRef.current.play() })
    safeSet("pause", () => actionsRef.current.pause())
    safeSet("previoustrack", () => { if (actionsRef.current.track) actionsRef.current.onPrevious() })
    safeSet("nexttrack", () => { if (actionsRef.current.track) actionsRef.current.onNext() })
    safeSet("seekto", (details) => {
      const element = audio.current
      if (!element || actionsRef.current.live || details.seekTime == null || !actionsRef.current.duration) return
      const target = Math.max(0, Math.min(actionsRef.current.duration, details.seekTime))
      element.currentTime = target
      setProgress(target)
    })
    safeSet("seekbackward", (details) => {
      const element = audio.current
      if (!element || actionsRef.current.live || !actionsRef.current.duration) return
      const target = Math.max(0, element.currentTime - (details.seekOffset ?? 10))
      element.currentTime = target
      setProgress(target)
    })
    safeSet("seekforward", (details) => {
      const element = audio.current
      if (!element || actionsRef.current.live || !actionsRef.current.duration) return
      const target = Math.min(actionsRef.current.duration, element.currentTime + (details.seekOffset ?? 10))
      element.currentTime = target
      setProgress(target)
    })
    safeSet("stop", () => {
      actionsRef.current.pause()
      if (audio.current && !actionsRef.current.live) { audio.current.currentTime = 0; setProgress(0) }
    })
    return () => {
      for (const action of ["play", "pause", "previoustrack", "nexttrack", "seekto", "seekbackward", "seekforward", "stop"] as const) safeSet(action, null)
    }
  }, [])

  // Keep OS lock-screen progress bar in sync on Android/iOS/desktop.
  useEffect(() => {
    if (!("mediaSession" in navigator) || typeof navigator.mediaSession.setPositionState !== "function") return
    if (!track || live || !duration || !Number.isFinite(duration)) return
    try {
      navigator.mediaSession.setPositionState({
        duration,
        playbackRate: audio.current?.playbackRate || 1,
        position: Math.max(0, Math.min(progress, duration)),
      })
    } catch { /* ignore unsupported state transitions */ }
  }, [track, live, duration, progress])

  // In-app playback shortcuts: Space (play/pause), Left/Right (±5s), M (mute).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return
      const current = actionsRef.current
      if (event.key === " " && !target?.closest("button, a, [role='button']")) {
        if (!current.track || current.resolving) return
        event.preventDefault()
        if (current.playing || current.connecting) current.pause()
        else current.play()
      } else if ((event.key === "m" || event.key === "M") && !event.repeat) {
        event.preventDefault()
        current.toggleMute()
      } else if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && !target?.closest("button, a, [role='button']")) {
        const element = audio.current
        if (!element || !current.track || current.live || !current.duration || current.resolving) return
        event.preventDefault()
        const delta = event.key === "ArrowRight" ? 5 : -5
        const nextTime = Math.max(0, Math.min(current.duration, element.currentTime + delta))
        element.currentTime = nextTime
        setProgress(nextTime)
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [])

  // Torrent and remote mobile streams may buffer on slow connections.
  useEffect(() => { if (!isTorrent && !isRemoteStream) setBuffering(false) }, [isTorrent, isRemoteStream, trackId])

  // A live has no total duration. Its timeline grows with the audio received
  // in this connection, rather than treating Infinity as a fixed duration.
  const liveEnd = Math.max(progress, bufferedEnd, 1)
  const updateLiveBuffer = (element: HTMLAudioElement) => {
    if (!live) return
    const ranges = element.buffered
    const end = ranges.length ? ranges.end(ranges.length - 1) : 0
    setBufferedEnd(Number.isFinite(end) ? end : 0)
  }

  const status = connecting ? "Conectando à transmissão…" : resolving ? "Buscando áudio…" : (isRemoteStream && buffering) ? (remoteRetries.current > 0 ? "Reconectando…" : "Carregando áudio…") : subtitle
  const seekTo = (time: number) => { if (audio.current) audio.current.currentTime = time; setProgress(time) }

  return <>
  <footer className="player-bar" aria-label="Player de música">
    <audio ref={audio} preload="metadata"
      onLoadedMetadata={(event) => {
        if (resumeAt.current !== null && Number.isFinite(event.currentTarget.duration)) {
          event.currentTarget.currentTime = Math.min(resumeAt.current, event.currentTarget.duration)
          resumeAt.current = null
        }
      }}
      onPlay={() => { setPlaying(true); if (track) onStarted(track.id) }}
      onPause={() => setPlaying(false)}
      onWaiting={() => { if (isTorrent || isRemoteStream) setBuffering(true) }}
      onStalled={() => { if (isTorrent || isRemoteStream) setBuffering(true) }}
      onPlaying={() => { setBuffering(false); remoteRetries.current = 0; if (live) { setConnecting(false); retries.current = 0 } }}
      onCanPlay={() => setBuffering(false)}
      onEmptied={() => { setProgress(0); setBufferedEnd(0) }}
      onProgress={(event) => updateLiveBuffer(event.currentTarget)}
      onTimeUpdate={(event) => { setBuffering(false); setProgress(event.currentTarget.currentTime); updateLiveBuffer(event.currentTarget) }}
      onDurationChange={(event) => setDuration(Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : 0)}
      onError={(event) => {
        // A paused live's stream ends on purpose; only a live that was playing reconnects.
        if (live) { if (!livePaused.current && event.currentTarget.getAttribute("src")) reconnectLive(); return }
        if (isRemoteStream && retryRemoteStream()) return
        setPlaying(false); setBuffering(false)
        if (track && isYouTube) failedStream.current = track.id
        if (track) onError(isYouTube ? `Não foi possível reproduzir “${track.title}”. Toque de novo para buscar o áudio outra vez. ${YT_DLP_UPDATE_HINT}` : isTorrent ? `Não foi possível reproduzir “${track.title}” pelo torrent. Ele pode estar sem seeds; pare os torrents e tente outro resultado.` : isRemoteStream ? `Conexão perdida ao reproduzir “${track.title}”. Verifique o sinal e toque em reproduzir para continuar.` : `Não foi possível abrir “${track.title}”. O arquivo pode ter sido movido ou usar um formato não compatível.`)
      }}
      onEnded={() => {
        // A live never ends on its own: reconnect instead of moving on.
        if (live) { if (!livePaused.current) reconnectLive() }
        else if (mode === "one") { if (audio.current) audio.current.currentTime = 0; play() } else { setPlaying(false); onNext(true) }
      }}
    />
    <div className="player-track">
      <button type="button" className="player-track-trigger" disabled={!track} aria-label="Expandir player" onClick={() => { if (track) setNowPlayingOpen(true) }}>
        <Cover cover={track?.cover} />
        <div className="truncate"><strong>{track?.title ?? "Nenhuma música selecionada"}</strong><span>{track ? status : "Abra arquivos ou adicione uma pasta"}</span></div>
      </button>
      <Button variant="ghost" size="icon" disabled={!track} aria-label={liked ? "Remover dos favoritos" : "Favoritar música"} aria-pressed={liked} className={liked ? "accent" : ""} onClick={onLike}><Heart fill={liked ? "currentColor" : "none"} /></Button>
      {isTorrent && onSave ? <Button variant="ghost" size="icon" aria-label="Salvar na biblioteca" title="Salvar na biblioteca" onClick={onSave}><Download /></Button> : null}
    </div>
    <div className="player-center">
      <div className="playback-controls">
        <Button variant="ghost" size="icon" aria-label={`Modo: ${labels[mode]}`} title={labels[mode]} className={mode !== "order" ? "accent" : ""} onClick={() => onMode(modes[(modes.indexOf(mode) + 1) % modes.length])}>{mode === "shuffle" ? <Shuffle /> : mode === "one" ? <Repeat1 /> : <Repeat />}</Button>
        <Button variant="ghost" size="icon" aria-label="Música anterior" disabled={!track} onClick={onPrevious}><SkipBack /></Button>
        <Button size="icon" className="play-button" aria-label={playing || connecting ? "Pausar" : resolving ? "Buscando áudio" : "Reproduzir"} disabled={!track || resolving} onClick={() => { if (playing || connecting) pause(); else play() }}>{playing || connecting ? <Pause fill="currentColor" /> : <Play fill="currentColor" />}</Button>
        <Button variant="ghost" size="icon" aria-label="Próxima música" disabled={!track} onClick={() => onNext()}><SkipForward /></Button>
      </div>
      {live
        ? <div className="seek live">
          <span>{formatTime(progress)}</span>
          <div className="live-progress" role="progressbar" aria-label="Reprodução da transmissão ao vivo" aria-valuemin={0} aria-valuemax={liveEnd} aria-valuenow={progress} aria-valuetext={`${formatTime(progress)} reproduzidos nesta conexão`} title="Áudio reproduzido e carregado nesta conexão. Transmissões ao vivo não permitem avançar ou retroceder.">
            <i className="live-progress-buffer" style={{ width: `${bufferedEnd / liveEnd * 100}%` }} />
            <i className="live-progress-played" style={{ width: `${progress / liveEnd * 100}%` }} />
          </div>
          <span className="live-badge" title="Transmissão ao vivo">Ao vivo</span>
        </div>
        : <div className="seek"><span>{formatTime(progress)}</span><Slider max={duration || 1} step={0.1} value={Math.min(progress, duration || 1)} disabled={!track || !duration || resolving} aria-label="Posição da música" onChange={(event) => seekTo(Number(event.target.value))} /><span>{formatTime(duration)}</span></div>}
    </div>
    <div className="player-right">{onRemoteQuality && remoteQuality ? <Button variant="outline" size="xs" className="quality-button" aria-label={`Qualidade do áudio: ${currentQuality.label}`} title={`Qualidade do áudio: ${currentQuality.label}`} onClick={() => selectQuality(qualities[(qualities.findIndex((item) => item.value === remoteQuality) + 1) % qualities.length]!.value)}>{currentQuality.short}</Button> : null}<Button variant="ghost" size="icon-xs" aria-label={volume === 0 ? "Ativar som" : "Silenciar"} aria-pressed={volume === 0} title={volume === 0 ? "Ativar som (M)" : "Silenciar (M)"} onClick={toggleMute}>{volume === 0 ? <VolumeX size={18} /> : <Volume2 size={18} />}</Button><Slider step={0.01} value={volume} aria-label="Volume" onChange={(event) => onVolume(Number(event.target.value))} /><Button variant="ghost" size="icon" aria-label="Abrir fila de reprodução" onClick={onQueue}><ListMusic /></Button></div>
  </footer>
  <Dialog.Root open={nowPlayingOpen && !!track} onOpenChange={(open) => { setNowPlayingOpen(open); if (!open) setShowQueue(false) }}>
    <Dialog.Portal>
    <Dialog.Backdrop className="now-playing-backdrop" />
    {track ? <Dialog.Popup className={`now-playing-overlay${showQueue ? " is-queue" : ""}`}>
      <div className="now-playing-header">
        <Dialog.Close render={<Button variant="ghost" size="icon" aria-label="Fechar player" />}><ChevronDown size={24} /></Dialog.Close>
        <span>{showQueue ? "FILA DE REPRODUÇÃO" : "TOCANDO AGORA"}</span>
        <span className="now-playing-header-spacer" aria-hidden="true" />
      </div>
      {showQueue && queue ? (
        <>
          <div className="now-playing-mini-track">
            <button type="button" className="now-playing-mini-trigger" aria-label="Voltar para a capa" onClick={() => setShowQueue(false)}>
              <Cover cover={track.cover} />
              <div className="truncate">
                <Dialog.Title>{track.title}</Dialog.Title>
                <p>{status}</p>
              </div>
            </button>
            <div className="now-playing-meta-actions">
              {isTorrent && onSave ? <Button variant="ghost" size="icon" aria-label="Salvar na biblioteca" title="Salvar na biblioteca" onClick={onSave}><Download size={20} /></Button> : null}
              <Button variant="ghost" size="icon" aria-label={liked ? "Remover dos favoritos" : "Favoritar música"} aria-pressed={liked} className={liked ? "accent" : ""} onClick={onLike}><Heart size={20} fill={liked ? "currentColor" : "none"} /></Button>
            </div>
          </div>
          <div className="now-playing-queue-bar">
            <span className="muted">{queue.tracks.length} música(s)</span>
            <div className="now-playing-queue-actions">
              <Button variant="outline" size="xs" disabled={!queue.tracks.length} onClick={() => { setNowPlayingOpen(false); setShowQueue(false); queue.onSaveAsPlaylist() }}><Plus size={14} />Salvar playlist</Button>
              <Button variant="ghost" size="xs" disabled={!queue.tracks.length} onClick={queue.onClear}><Trash2 size={14} />Limpar</Button>
            </div>
          </div>
          <div className="now-playing-queue-list">
            {queue.tracks.map((item) => {
              const current = item.id === track.id
              return <div key={item.id} ref={current ? activeQueueRow : undefined} className={`now-playing-queue-row${current ? " active" : ""}`}>
                <button type="button" aria-current={current ? "true" : undefined} onClick={() => queue.onPlay(item.id)}>
                  <Cover cover={item.cover} />
                  <div className="truncate">
                    <strong>{item.title}</strong>
                    <span>{trackArtist(item) || item.album || item.format}</span>
                  </div>
                </button>
                <Button variant="ghost" size="icon-xs" aria-label={`Remover ${item.title} da fila`} onClick={() => queue.onRemove(item.id)}>
                  <X size={16} />
                </Button>
              </div>
            })}
            {!queue.tracks.length ? <p className="muted">Reproduza uma música para começar uma fila.</p> : null}
          </div>
        </>
      ) : (
        <>
          <div className="now-playing-cover"><Cover cover={track.cover} size="large" /></div>
          <div className="now-playing-meta">
            <div className="truncate">
              <Dialog.Title>{track.title}</Dialog.Title>
              <p>{status}</p>
            </div>
            <div className="now-playing-meta-actions">
              {isTorrent && onSave ? <Button variant="ghost" size="icon" aria-label="Salvar na biblioteca" title="Salvar na biblioteca" onClick={onSave}><Download size={22} /></Button> : null}
              <Button variant="ghost" size="icon" aria-label={liked ? "Remover dos favoritos" : "Favoritar música"} aria-pressed={liked} className={liked ? "accent" : ""} onClick={onLike}><Heart size={24} fill={liked ? "currentColor" : "none"} /></Button>
            </div>
          </div>
          {!live ? (
            <div className="now-playing-seek">
              <Slider max={duration || 1} step={0.1} value={Math.min(progress, duration || 1)} disabled={!duration || resolving} aria-label="Posição da música" onChange={(event) => seekTo(Number(event.target.value))} />
              <div className="now-playing-times"><span>{formatTime(progress)}</span><span>{formatTime(duration)}</span></div>
            </div>
          ) : null}
        </>
      )}
      <div className="now-playing-controls">
        <Button variant="ghost" size="icon" aria-label={`Modo: ${labels[mode]}`} className={mode !== "order" ? "accent" : ""} onClick={() => onMode(modes[(modes.indexOf(mode) + 1) % modes.length])}>{mode === "shuffle" ? <Shuffle size={22} /> : mode === "one" ? <Repeat1 size={22} /> : <Repeat size={22} />}</Button>
        <Button variant="ghost" size="icon" aria-label="Música anterior" onClick={onPrevious}><SkipBack size={28} /></Button>
        <Button size="icon" className="play-button now-playing-play" aria-label={playing || connecting ? "Pausar" : "Reproduzir"} disabled={resolving} onClick={() => { if (playing || connecting) pause(); else play() }}>{playing || connecting ? <Pause size={28} fill="currentColor" /> : <Play size={28} fill="currentColor" />}</Button>
        <Button variant="ghost" size="icon" aria-label="Próxima música" onClick={() => onNext()}><SkipForward size={28} /></Button>
        <Button variant="ghost" size="icon" aria-label={showQueue ? "Voltar para a capa" : "Abrir fila de reprodução"} aria-pressed={showQueue} className={showQueue ? "now-playing-queue-toggle active" : "now-playing-queue-toggle"} onClick={toggleQueueView}><ListMusic size={22} /></Button>
      </div>
      {!showQueue && onRemoteQuality && remoteQuality ? (
        <div className="now-playing-quality" role="group" aria-label="Qualidade do áudio">
          {qualities.map((option) => (
            <Button key={option.value} size="xs" variant={remoteQuality === option.value ? "secondary" : "ghost"} aria-pressed={remoteQuality === option.value} onClick={() => selectQuality(option.value)}>{option.label}</Button>
          ))}
        </div>
      ) : null}
    </Dialog.Popup> : null}
    </Dialog.Portal>
  </Dialog.Root>
  </>
}
