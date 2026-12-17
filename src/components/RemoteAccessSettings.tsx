import { useEffect, useState, type FormEvent } from "react"
import { Check, Copy, KeyRound, Loader2, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { errorMessage, formatSize, type RemoteAccessState } from "@/library"

const CACHE_LIMITS_MB = [128, 256, 512, 1024, 2048] as const

function generatePassword(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("")
}

export function RemoteAccessSettings() {
  const desktop = window.desktop
  const [state, setState] = useState<RemoteAccessState | null>(null)
  const [enabled, setEnabled] = useState(false)
  const [port, setPort] = useState("3847")
  const [bindLan, setBindLan] = useState(false)
  const [preventSleep, setPreventSleep] = useState(true)
  const [transcodeMaxMb, setTranscodeMaxMb] = useState(512)
  const [password, setPassword] = useState("")
  const [saving, setSaving] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [message, setMessage] = useState("")
  const [error, setError] = useState("")
  const [copied, setCopied] = useState("")

  const hydrate = (next: RemoteAccessState) => {
    setState(next)
    setEnabled(next.settings.enabled)
    setPort(String(next.settings.port))
    setBindLan(next.settings.bindLan)
    setPreventSleep(next.settings.preventSleep)
    setTranscodeMaxMb(next.settings.transcodeMaxMb)
  }

  useEffect(() => {
    if (!desktop) return
    let active = true
    const unsubscribe = desktop.onRemoteState((next) => { if (active) setState(next) })
    desktop.remoteState().then((next) => { if (active) hydrate(next) }).catch(() => {})
    return () => { active = false; unsubscribe() }
  }, [desktop])

  if (!desktop) return <p className="muted">Disponível no aplicativo desktop.</p>
  if (!state) return <p className="muted">Carregando…</p>

  const copyText = (key: string, value: string) => {
    void navigator.clipboard?.writeText(value).then(() => {
      setCopied(key)
      window.setTimeout(() => setCopied((current) => (current === key ? "" : current)), 1800)
    }).catch(() => {})
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    setSaving(true)
    setError("")
    setMessage("")
    try {
      const next = await desktop.updateRemote({
        enabled,
        port: Number(port),
        bindLan,
        preventSleep,
        transcodeMaxMb,
        ...(password.trim() ? { password: password.trim() } : {}),
      })
      hydrate(next)
      setPassword("")
      setMessage(next.running ? "Acesso remoto ativo e salvo." : "Configurações de acesso remoto salvas.")
    } catch (caught) {
      setError(errorMessage(caught, "Não foi possível salvar as configurações de acesso remoto."))
    } finally {
      setSaving(false)
    }
  }

  const handleClearCache = async () => {
    setClearing(true)
    setError("")
    setMessage("")
    try {
      const next = await desktop.clearTranscodeCache()
      setState(next)
      setMessage("Cache de transcodificação limpo.")
    } catch (caught) {
      setError(errorMessage(caught, "Não foi possível limpar o cache."))
    } finally {
      setClearing(false)
    }
  }

  return <form className="indexer-form remote-settings" onSubmit={(event) => void handleSubmit(event)}>
    <div className="remote-status-row">
      <span className={`remote-badge ${state.running ? "active" : ""}`}>
        {state.running ? `Ativo na porta ${state.port}` : "Desativado"}
      </span>
      {state.preventingSleep ? <span className="muted">Suspensão bloqueada</span> : null}
    </div>

    <p className="muted">
      Libera sua biblioteca (arquivos locais e YouTube) para ouvir no celular fora de casa via Tailscale ou Wi-Fi local, com transcodificação AAC para economizar 4G no iPhone.
    </p>

    {!state.ffmpegAvailable ? (
      <p className="muted discover-error" role="status">
        O ffmpeg não foi encontrado no sistema. A biblioteca ainda funciona, mas a transcodificação móvel (128k/192k) e lives do YouTube exigem o ffmpeg instalado.
      </p>
    ) : null}

    <label className="remote-check">
      <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
      <span>Ativar servidor de acesso remoto</span>
    </label>

    <div className="form-field">
      <label className="field-label" htmlFor="remote-password">Senha de acesso</label>
      <div className="remote-inline">
        <Input
          id="remote-password"
          type="password"
          autoComplete="new-password"
          placeholder={state.settings.passwordSet ? "•••••••• (salva — preencha apenas para trocar)" : "Defina uma senha forte"}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
        <Button type="button" variant="outline" size="sm" onClick={() => setPassword(generatePassword())}>
          <KeyRound size={15} />Gerar
        </Button>
        {password ? (
          <Button type="button" variant="outline" size="icon-sm" aria-label="Copiar senha" onClick={() => copyText("password", password)}>
            {copied === "password" ? <Check size={15} /> : <Copy size={15} />}
          </Button>
        ) : null}
      </div>
      <span className="muted">Armazenada criptografada neste computador e exigida para entrar pelo celular.</span>
    </div>

    <div className="remote-grid">
      <div className="form-field">
        <label className="field-label" htmlFor="remote-port">Porta HTTP</label>
        <Input id="remote-port" type="number" min={1024} max={65535} value={port} onChange={(event) => setPort(event.target.value)} />
      </div>
      <div className="form-field">
        <label className="field-label" htmlFor="remote-cache-limit">Cache de transcodificação</label>
        <select id="remote-cache-limit" className="selection-select remote-select" value={transcodeMaxMb} onChange={(event) => setTranscodeMaxMb(Number(event.target.value))}>
          {CACHE_LIMITS_MB.map((mb) => (
            <option key={mb} value={mb}>{mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`}</option>
          ))}
        </select>
      </div>
    </div>

    <label className="remote-check">
      <input type="checkbox" checked={bindLan} onChange={(event) => setBindLan(event.target.checked)} />
      <span>Aceitar conexões na rede local (Wi-Fi — 0.0.0.0). Deixe desmarcado para usar apenas com Tailscale (127.0.0.1).</span>
    </label>

    <label className="remote-check">
      <input type="checkbox" checked={preventSleep} onChange={(event) => setPreventSleep(event.target.checked)} />
      <span>Impedir que o computador suspenda enquanto o acesso remoto estiver ativo</span>
    </label>

    <div className="sheet-actions">
      <Button type="submit" disabled={saving}>
        {saving ? <Loader2 className="spin" size={16} /> : null}
        Salvar e aplicar
      </Button>
      <Button type="button" variant="outline" disabled={clearing || state.cache.files === 0} onClick={() => void handleClearCache()}>
        {clearing ? <Loader2 className="spin" size={16} /> : <Trash2 size={15} />}
        Limpar cache ({state.cache.files ? `${state.cache.files} arq. · ${formatSize(state.cache.bytes)}` : "vazio"})
      </Button>
    </div>

    {state.error ? <p className="muted discover-error" role="alert">{state.error}</p> : null}
    {error ? <p className="muted discover-error" role="alert">{error}</p> : null}
    {message ? <p className="muted discover-ok" role="status">{message}</p> : null}

    {state.running ? (
      <div className="remote-connect-box">
        <strong>Conectar no iPhone (via Tailscale HTTPS)</strong>
        <p className="muted">Execute no terminal deste computador para gerar um endereço HTTPS privado (necessário para instalar o PWA no iOS):</p>
        <div className="remote-code-row">
          <code className="settings-path">{state.tailscaleCommand}</code>
          <Button type="button" variant="outline" size="icon-sm" aria-label="Copiar comando Tailscale" onClick={() => copyText("tailscale", state.tailscaleCommand)}>
            {copied === "tailscale" ? <Check size={15} /> : <Copy size={15} />}
          </Button>
        </div>
        {state.urls.length ? (
          <div className="remote-urls">
            <span className="muted">Endereços locais ativos:</span>
            {state.urls.map((url) => (
              <div key={url} className="remote-code-row">
                <code className="settings-path">{url}</code>
                <Button type="button" variant="outline" size="icon-sm" aria-label={`Copiar ${url}`} onClick={() => copyText(url, url)}>
                  {copied === url ? <Check size={15} /> : <Copy size={15} />}
                </Button>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    ) : null}
  </form>
}
